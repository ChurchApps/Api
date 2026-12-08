import "reflect-metadata";
import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";

const getDb = mock.fn<(...args: unknown[]) => unknown>();
mock.module("../../db/index.js", { exports: { getDb } });
mock.module("@churchapps/apihelper", { exports: { DateHelper: undefined, UniqueIdHelper: { shortId: () => "gen_id" } } });

const { ArrangementRepo } = await import("../ArrangementRepo.js");

function recordingDb(rows: unknown[]) {
  const calls: { method: string; args: unknown[] }[] = [];
  const proxy: Record<string, unknown> = new Proxy({}, {
    get(_t, prop) {
      if (typeof prop === "symbol" || prop === "then") return undefined;
      if (prop === "execute") return async () => rows;
      return (...args: unknown[]) => { calls.push({ method: prop as string, args }); return proxy; };
    }
  });
  return { proxy, calls };
}

describe("ArrangementRepo.loadFreeShowIds", () => {
  afterEach(() => getDb.mock.restore());

  it("selects only freeShowId for the church and drops blank ids", async () => {
    const { proxy, calls } = recordingDb([{ freeShowId: "a" }, { freeShowId: "" }, { freeShowId: "b" }]);
    getDb.mock.mockImplementation(() => proxy);

    const ids = await new ArrangementRepo().loadFreeShowIds("c1");

    assert.deepEqual(ids, ["a", "b"]);
    assert.equal(calls.find((c) => c.method === "selectFrom")?.args[0], "arrangements as a");
    assert.deepEqual(calls.find((c) => c.method === "select")?.args[0], ["a.freeShowId"]);
    assert.equal(calls.some((c) => c.method === "selectAll"), false);
    assert.deepEqual(calls.find((c) => c.method === "where" && c.args[0] === "a.churchId")?.args, ["a.churchId", "=", "c1"]);
    assert.deepEqual(calls.find((c) => c.method === "where" && c.args[0] === "a.freeShowId")?.args, ["a.freeShowId", "is not", null]);
  });

  it("only counts arrangements whose song still exists (FreeShow#3999)", async () => {
    const { proxy, calls } = recordingDb([]);
    getDb.mock.mockImplementation(() => proxy);
    await new ArrangementRepo().loadFreeShowIds("c1");
    assert.equal(calls.find((c) => c.method === "innerJoin")?.args[0], "songs as s");
  });
});

describe("ArrangementRepo song-scoped FreeShow lookups", () => {
  for (const [method, args, column] of [
    ["loadByFreeShowId", ["c1", "fs1"], "a.freeShowId"],
    ["loadBySongDetailId", ["c1", "sd1"], "a.songDetailId"]
  ] as const) {
    it(`${method} joins live songs and selects only arrangement columns`, async () => {
      const { proxy, calls } = recordingDb([]);
      getDb.mock.mockImplementation(() => proxy);
      await new ArrangementRepo()[method](args[0], args[1]);
      assert.equal(calls.find((c) => c.method === "innerJoin")?.args[0], "songs as s");
      assert.deepEqual(calls.find((c) => c.method === "selectAll")?.args, ["a"]);
      assert.deepEqual(calls.find((c) => c.method === "where" && c.args[0] === column)?.args, [column, "=", args[1]]);
    });
  }
});
