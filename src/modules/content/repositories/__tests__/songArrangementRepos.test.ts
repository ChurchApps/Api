import "reflect-metadata";
import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import { assertContainsEqual, assertObjectContains } from "../../../../__tests__/assertHelpers.js";

const getDb = mock.fn<(...args: unknown[]) => unknown>();
mock.module("../../db/index.js", { exports: { getDb } });
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: { shortId: () => "gen_id" }, DateHelper: { toMysqlDate: (d: Date) => d } } });

const { SongRepo } = await import("../SongRepo.js");
const { ArrangementRepo } = await import("../ArrangementRepo.js");
const { SongDetailRepo } = await import("../SongDetailRepo.js");
const { SongDetailLinkRepo } = await import("../SongDetailLinkRepo.js");

// Records Kysely builder calls for assertion without DB execution.
function recordingDb(results: { execute?: unknown; executeTakeFirst?: unknown } = {}) {
  const calls: { method: string; args: unknown[] }[] = [];
  const proxy: Record<string, unknown> = new Proxy(
    {},
    {
      get(_t, prop) {
        if (typeof prop === "symbol" || prop === "then") return undefined;
        if (prop === "execute") return async () => results.execute ?? [];
        if (prop === "executeTakeFirst") return async () => results.executeTakeFirst ?? null;
        return (...args: unknown[]) => {
          calls.push({ method: prop as string, args });
          return proxy;
        };
      }
    }
  );
  return { proxy, calls };
}

const firstArg = (calls: { method: string; args: unknown[] }[], method: string) => calls.find((c) => c.method === method)?.args[0];

describe("SongRepo persists song identity (songDetailId)", () => {
  afterEach(() => getDb.mock.restore());

  it("includes songDetailId in the insert on create", async () => {
    const { proxy, calls } = recordingDb();
    getDb.mock.mockImplementation(() => proxy);
    await new SongRepo().save({ churchId: "c1", songDetailId: "sd1", name: "Amazing Grace", dateAdded: new Date() });
    assert.equal(firstArg(calls, "insertInto"), "songs");
    assertObjectContains(firstArg(calls, "values"), { songDetailId: "sd1", name: "Amazing Grace" });
  });

  it("includes songDetailId in the set on update", async () => {
    const { proxy, calls } = recordingDb();
    getDb.mock.mockImplementation(() => proxy);
    await new SongRepo().save({ id: "s1", churchId: "c1", songDetailId: "sd1", name: "Amazing Grace", dateAdded: new Date() });
    assert.equal(firstArg(calls, "updateTable"), "songs");
    assertObjectContains(firstArg(calls, "set"), { songDetailId: "sd1" });
  });

  it("search joins songDetails via the song's identity, not an arrangement", async () => {
    const { proxy, calls } = recordingDb({ execute: [] });
    getDb.mock.mockImplementation(() => proxy);
    await new SongRepo().search("c1", "amazing grace");
    const joins = calls.filter((c) => c.method === "innerJoin");
    assert.equal(joins.some((c) => c.args[0] === "songDetails as sd" && c.args[2] === "s.songDetailId"), true);
    assert.equal(joins.some((c) => c.args[2] === "a.songDetailId"), false);
  });
});

describe("ArrangementRepo persists per-arrangement musical fields", () => {
  afterEach(() => getDb.mock.restore());

  const musical = { bpm: 120, seconds: 245, meter: "4/4", sequence: "V1 C V2 C B C" };

  it("includes bpm/seconds/meter/sequence in the insert on create", async () => {
    const { proxy, calls } = recordingDb();
    getDb.mock.mockImplementation(() => proxy);
    await new ArrangementRepo().save({ churchId: "c1", songId: "s1", name: "Acoustic", lyrics: "", ...musical });
    assert.equal(firstArg(calls, "insertInto"), "arrangements");
    assertObjectContains(firstArg(calls, "values"), musical);
  });

  it("includes bpm/seconds/meter/sequence in the set on update", async () => {
    const { proxy, calls } = recordingDb();
    getDb.mock.mockImplementation(() => proxy);
    await new ArrangementRepo().save({ id: "a1", churchId: "c1", songId: "s1", name: "Acoustic", lyrics: "", ...musical });
    assert.equal(firstArg(calls, "updateTable"), "arrangements");
    assertObjectContains(firstArg(calls, "set"), musical);
  });
});

describe("SongDetailRepo.loadForChurch resolves identity from the song", () => {
  afterEach(() => getDb.mock.restore());

  it("joins songDetails on song.songDetailId and no longer through arrangements", async () => {
    const { proxy, calls } = recordingDb({ execute: [] });
    getDb.mock.mockImplementation(() => proxy);
    await new SongDetailRepo().loadForChurch("c1");
    const joins = calls.filter((c) => c.method === "innerJoin");
    assert.equal(joins.some((c) => c.args[0] === "songDetails as sd" && c.args[2] === "s.songDetailId"), true);
    assert.equal(joins.some((c) => String(c.args[0]).startsWith("arrangements")), false);
  });
});

describe("SongDetailLinkRepo.loadForChurchByService", () => {
  afterEach(() => getDb.mock.restore());

  it("scopes the links to songs in the church's library", async () => {
    const { proxy, calls } = recordingDb();
    getDb.mock.mockImplementation(() => proxy);
    await new SongDetailLinkRepo().loadForChurchByService("c1", "CCLI");
    assert.equal(firstArg(calls, "innerJoin"), "songs as s");
    const wheres = calls.filter((c) => c.method === "where").map((c) => c.args);
    for (const expected of [["s.churchId", "=", "c1"], ["l.service", "=", "CCLI"]]) assertContainsEqual(wheres, expected);
  });
});
