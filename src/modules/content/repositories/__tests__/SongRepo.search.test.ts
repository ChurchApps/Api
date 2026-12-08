import "reflect-metadata";
import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import { assertContainsEqual } from "../../../../__tests__/assertHelpers.js";

const getDb = mock.fn<(...args: unknown[]) => unknown>();
mock.module("../../db/index.js", { exports: { getDb } });
mock.module("@churchapps/apihelper", {
  exports: {
    UniqueIdHelper: { shortId: () => "gen_id" },
    DateHelper: { toMysqlDate: (d: Date) => d }
  }
});

const { SongRepo } = await import("../SongRepo.js");

function recordingDb() {
  const calls: { method: string; args: unknown[] }[] = [];
  const proxy: Record<string, unknown> = new Proxy({}, {
    get(_t, prop) {
      if (typeof prop === "symbol" || prop === "then") return undefined;
      if (prop === "execute" || prop === "executeTakeFirst") return async (): Promise<unknown[]> => [];
      return (...args: unknown[]) => { calls.push({ method: prop as string, args }); return proxy; };
    }
  });
  return { proxy, calls };
}

// Issue #1084: /songs/search ran an unbounded 4-table join, so a church with a
// large library waited on (and downloaded) every matching arrangement key.
describe("SongRepo.search", () => {
  afterEach(() => getDb.mock.restore());

  it("bounds the result set with a default limit", async () => {
    const { proxy, calls } = recordingDb();
    getDb.mock.mockImplementation(() => proxy);
    await new SongRepo().search("c1", "amazing grace");
    const limit = calls.find((c) => c.method === "limit");
    assert.notEqual(limit, undefined);
    assert.ok((limit?.args[0] as number) > 0);
  });

  it("honors an explicit limit", async () => {
    const { proxy, calls } = recordingDb();
    getDb.mock.mockImplementation(() => proxy);
    await new SongRepo().search("c1", "amazing grace", 25);
    assert.equal(calls.find((c) => c.method === "limit")?.args[0], 25);
  });

  it("orders results so the bounded page is deterministic", async () => {
    const { proxy, calls } = recordingDb();
    getDb.mock.mockImplementation(() => proxy);
    await new SongRepo().search("c1", "amazing grace");
    assert.deepEqual(calls.filter((c) => c.method === "orderBy").map((c) => c.args[0]), ["sd.title", "sd.artist"]);
  });

  it("still scopes the search to the church", async () => {
    const { proxy, calls } = recordingDb();
    getDb.mock.mockImplementation(() => proxy);
    await new SongRepo().search("c1", "amazing grace");
    assert.deepEqual(calls.find((c) => c.method === "where" && c.args[0] === "s.churchId")?.args, ["s.churchId", "=", "c1"]);
  });

  // Issue #1406: the plan song picker could not tell arrangements apart.
  it("returns each key's arrangement name", async () => {
    const { proxy, calls } = recordingDb();
    getDb.mock.mockImplementation(() => proxy);
    await new SongRepo().search("c1", "amazing grace");
    const columns = calls.filter((c) => c.method === "select").flatMap((c) => c.args[0]);
    assert.ok(columns.includes("a.name as arrangementName"));
  });

  // Issue #1726: only songs was scoped to the church, so MySQL scanned every
  // church's arrangement keys before filtering. Each join must carry churchId.
  it("scopes the arrangement and key joins to the church", async () => {
    const { proxy, calls } = recordingDb();
    getDb.mock.mockImplementation(() => proxy);
    await new SongRepo().search("c1", "amazing grace");
    const joinConditions = (table: string) => {
      const join = calls.find((c) => c.method === "innerJoin" && c.args[0] === table);
      assert.equal(typeof join?.args[1], "function");
      const { proxy: jb, calls: jbCalls } = recordingDb();
      (join?.args[1] as (j: unknown) => unknown)(jb);
      return jbCalls;
    };
    const a = joinConditions("arrangements as a");
    assertContainsEqual(a, { method: "onRef", args: ["a.songId", "=", "s.id"] });
    assertContainsEqual(a, { method: "on", args: ["a.churchId", "=", "c1"] });
    const ak = joinConditions("arrangementKeys as ak");
    assertContainsEqual(ak, { method: "onRef", args: ["ak.arrangementId", "=", "a.id"] });
    assertContainsEqual(ak, { method: "on", args: ["ak.churchId", "=", "c1"] });
  });

  // Issue #1733: a plan item took the library's length even when the church
  // set a length on the arrangement it picked.
  it("returns the arrangement's length alongside the library's", async () => {
    const { proxy, calls } = recordingDb();
    getDb.mock.mockImplementation(() => proxy);
    await new SongRepo().search("c1", "amazing grace");
    const columns = calls.filter((c) => c.method === "select").flatMap((c) => c.args[0]);
    assert.ok(columns.includes("a.seconds as arrangementSeconds"));
  });
});
