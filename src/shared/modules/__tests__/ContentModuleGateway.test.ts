import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";

const KyselyPool = { getDb: mock.fn((): unknown => undefined) };
mock.module("../../infrastructure/KyselyPool.js", { exports: { KyselyPool } });
mock.module("../../infrastructure/RepoManager.js", { exports: { RepoManager: { getRepos: mock.fn() } } });

const { getContentModuleGateway } = await import("../ContentModuleGateway.js");

function recordingDb() {
  const calls: { method: string; args: unknown[] }[] = [];
  const proxy: Record<string, unknown> = new Proxy({}, {
    get(_t, prop) {
      if (typeof prop === "symbol" || prop === "then") return undefined;
      // Non-empty id lists so every cascade branch runs.
      if (prop === "execute") return async () => [{ id: "x1" }];
      // The cascade runs inside pool.transaction().execute(cb) — hand cb the same recording proxy.
      if (prop === "transaction") return () => ({ execute: async (cb: (db: unknown) => unknown) => cb(proxy) });
      return (...args: unknown[]) => { calls.push({ method: prop as string, args }); return proxy; };
    }
  });
  return { proxy, calls };
}

describe("ContentModuleGateway.deleteSiteContent", () => {
  // jest.restoreAllMocks(); mock.restoreAll() would also undo the module mocks.
  afterEach(() => KyselyPool.getDb.mock.restore());

  it("throws on an empty siteId (never cascades the primary '' sentinel)", async () => {
    await assert.rejects(getContentModuleGateway().deleteSiteContent("c1", ""));
  });

  it("cascades deletes across the site-scoped content tables, church-scoped", async () => {
    const { proxy, calls } = recordingDb();
    KyselyPool.getDb.mock.mockImplementation(() => proxy);
    await getContentModuleGateway().deleteSiteContent("c1", "s1");

    const deletes = calls.filter((c) => c.method === "deleteFrom").map((c) => c.args[0]);
    ["elements", "sections", "pageHistory", "pages", "blocks", "links", "globalStyles"].forEach((t) => {
      assert.ok(deletes.includes(t));
    });
    // Every query is church-scoped.
    const wheres = calls.filter((c) => c.method === "where");
    assert.equal(wheres.some((c) => c.args[0] === "churchId" && c.args[2] === "c1"), true);
    // Links + globalStyles are matched on the site directly.
    assert.equal(wheres.some((c) => c.args[0] === "siteId" && c.args[2] === "s1"), true);
  });
});
