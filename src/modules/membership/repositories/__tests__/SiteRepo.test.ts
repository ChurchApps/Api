import "reflect-metadata";
import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";

const getDb = mock.fn((): unknown => undefined);
mock.module("../../db/index.js", { exports: { getDb } });
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: { shortId: () => "site_gen" } } });

const { SiteRepo } = await import("../SiteRepo.js");

interface Call {
  method: string;
  args: unknown[];
}

function recordingDb(results: { execute?: unknown; executeTakeFirst?: unknown } = {}) {
  const calls: Call[] = [];
  const proxy: Record<string, unknown> = new Proxy({}, {
    get(_t, prop) {
      if (typeof prop === "symbol" || prop === "then") return undefined;
      if (prop === "execute") return async () => results.execute ?? [];
      if (prop === "executeTakeFirst") return async () => results.executeTakeFirst ?? null;
      return (...args: unknown[]) => { calls.push({ method: prop as string, args }); return proxy; };
    }
  });
  return { proxy, calls };
}
const firstArg = (calls: Call[], method: string) => calls.find((c) => c.method === method)?.args[0];
const whereCalls = (calls: Call[]) => calls.filter((c) => c.method === "where");

describe("SiteRepo persistence", () => {
  afterEach(() => mock.restoreAll());

  it("create writes id/churchId/name/subDomain with a generated id", async () => {
    const { proxy, calls } = recordingDb();
    getDb.mock.mockImplementation(() => (proxy));
    await new SiteRepo().save({ churchId: "c1", name: "Main", subDomain: "main" });
    assert.equal(firstArg(calls, "insertInto"), "sites");
    assert.deepEqual(firstArg(calls, "values"), { id: "site_gen", churchId: "c1", name: "Main", subDomain: "main" });
  });

  it("delete is scoped by id and churchId", async () => {
    const { proxy, calls } = recordingDb();
    getDb.mock.mockImplementation(() => (proxy));
    await new SiteRepo().delete("c1", "s1");
    assert.equal(firstArg(calls, "deleteFrom"), "sites");
    const wheres = whereCalls(calls);
    assert.equal(wheres.some((c) => c.args[0] === "id" && c.args[2] === "s1"), true);
    assert.equal(wheres.some((c) => c.args[0] === "churchId" && c.args[2] === "c1"), true);
  });

  it("loadBySubDomain queries the global namespace with no churchId filter", async () => {
    const { proxy, calls } = recordingDb({ executeTakeFirst: null });
    getDb.mock.mockImplementation(() => (proxy));
    await new SiteRepo().loadBySubDomain("main");
    const wheres = whereCalls(calls);
    assert.equal(wheres.some((c) => c.args[0] === "subDomain" && c.args[2] === "main"), true);
    assert.equal(wheres.some((c) => c.args[0] === "churchId"), false);
  });
});
