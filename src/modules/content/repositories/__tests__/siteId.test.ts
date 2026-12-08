import "reflect-metadata";
import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";

const getDb = mock.fn<(...args: unknown[]) => unknown>();
mock.module("../../db/index.js", { exports: { getDb } });
mock.module("@churchapps/apihelper", {
  exports: {
    UniqueIdHelper: { shortId: () => "gen" },
    ArrayHelper: { getAll: (arr: Record<string, unknown>[], prop: string, val: unknown) => (arr || []).filter((a) => a[prop] === val) }
  }
});

const { PageRepo } = await import("../PageRepo.js");
const { LinkRepo } = await import("../LinkRepo.js");
const { GlobalStyleRepo } = await import("../GlobalStyleRepo.js");
const { BlockRepo } = await import("../BlockRepo.js");

function recordingDb(opts: { execute?: unknown; executeTakeFirst?: unknown; takeFirstQueue?: unknown[] } = {}) {
  const calls: { method: string; args: unknown[] }[] = [];
  const queue = opts.takeFirstQueue ? [...opts.takeFirstQueue] : null;
  const proxy: Record<string, unknown> = new Proxy({}, {
    get(_t, prop) {
      if (typeof prop === "symbol" || prop === "then") return undefined;
      if (prop === "execute") return async () => opts.execute ?? [];
      if (prop === "executeTakeFirst") return async () => (queue ? queue.shift() : (opts.executeTakeFirst ?? null));
      return (...args: unknown[]) => { calls.push({ method: prop as string, args }); return proxy; };
    }
  });
  return { proxy, calls };
}
type Call = { method: string; args: unknown[] };
const firstArg = (calls: Call[], method: string) => calls.find((c) => c.method === method)?.args[0] as Record<string, unknown>;
const whereCalls = (calls: Call[]) => calls.filter((c) => c.method === "where");
const siteWheres = (calls: Call[]) => whereCalls(calls).filter((c) => c.args[0] === "siteId");

afterEach(() => getDb.mock.restore());

describe("PageRepo siteId", () => {
  it("loadByUrl filters by siteId", async () => {
    const { proxy, calls } = recordingDb({ executeTakeFirst: null });
    getDb.mock.mockImplementation(() => proxy);
    await new PageRepo().loadByUrl("c1", "/home", "s1");
    assert.equal(siteWheres(calls).some((c) => c.args[2] === "s1"), true);
  });

  it("create defaults siteId to ''", async () => {
    const { proxy, calls } = recordingDb();
    getDb.mock.mockImplementation(() => proxy);
    await new PageRepo().save({ churchId: "c1", url: "/home" });
    assert.equal(firstArg(calls, "values").siteId, "");
  });
});

describe("LinkRepo siteId", () => {
  it("loadByCategory filters by siteId", async () => {
    const { proxy, calls } = recordingDb({ execute: [] });
    getDb.mock.mockImplementation(() => proxy);
    await new LinkRepo().loadByCategory("c1", "footer", "s1");
    assert.equal(siteWheres(calls).some((c) => c.args[2] === "s1"), true);
  });

  it("sort scopes its reorder query by siteId", async () => {
    const { proxy, calls } = recordingDb({ execute: [] });
    getDb.mock.mockImplementation(() => proxy);
    await new LinkRepo().sort("c1", "footer", null, "s1");
    assert.equal(siteWheres(calls).some((c) => c.args[2] === "s1"), true);
  });
});

describe("GlobalStyleRepo siteId fallback", () => {
  it("falls back to the primary row when the site has none", async () => {
    const { proxy, calls } = recordingDb({ takeFirstQueue: [undefined, { id: "g0", siteId: "" }] });
    getDb.mock.mockImplementation(() => proxy);
    const result = await new GlobalStyleRepo().loadForChurch("c1", "s1");
    assert.deepEqual(result, { id: "g0", siteId: "" });
    assert.equal(siteWheres(calls).some((c) => c.args[2] === "s1"), true); // primary query for the site
    assert.equal(siteWheres(calls).some((c) => c.args[2] === ""), true);   // fallback query
  });

  it("does not fall back for the primary site", async () => {
    const { proxy, calls } = recordingDb({ takeFirstQueue: [undefined] });
    getDb.mock.mockImplementation(() => proxy);
    const result = await new GlobalStyleRepo().loadForChurch("c1", "");
    assert.equal(result, null);
    assert.equal(siteWheres(calls).length, 1); // single query, no fallback
  });
});

describe("BlockRepo siteId", () => {
  it("loadByBlockType with a site uses an IN (['', siteId]) filter", async () => {
    const { proxy, calls } = recordingDb({ execute: [] });
    getDb.mock.mockImplementation(() => proxy);
    await new BlockRepo().loadByBlockType("c1", "footerBlock", "s1");
    const w = siteWheres(calls)[0];
    assert.equal(w.args[1], "in");
    assert.deepEqual(w.args[2], ["", "s1"]);
  });

  it("loadByBlockType without a site filters siteId = ''", async () => {
    const { proxy, calls } = recordingDb({ execute: [] });
    getDb.mock.mockImplementation(() => proxy);
    await new BlockRepo().loadByBlockType("c1", "footerBlock");
    const w = siteWheres(calls)[0];
    assert.equal(w.args[1], "=");
    assert.equal(w.args[2], "");
  });
});
