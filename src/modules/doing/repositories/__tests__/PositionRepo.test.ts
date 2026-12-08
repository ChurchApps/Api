import "reflect-metadata";
import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
const getDb = mock.fn();
mock.module("../../db/index.js", { exports: { getDb } });
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: { shortId: () => "gen_id" } } });

const { PositionRepo } = await import("../PositionRepo.js");

function recordingDb() {
  const calls: { method: string; args: unknown[] }[] = [];
  const proxy = new Proxy<Record<string, unknown>>({}, {
    get(_t, prop) {
      if (typeof prop === "symbol" || prop === "then") return undefined;
      if (prop === "execute") return async () => [];
      if (prop === "executeTakeFirst") return async () => null;
      return (...args: unknown[]) => { calls.push({ method: prop as string, args }); return proxy; };
    }
  });
  return { proxy, calls };
}

const orderBys = (calls: { method: string; args: unknown[] }[]) => calls.filter((c) => c.method === "orderBy").map((c) => c.args[0]);

describe("PositionRepo sort order", () => {
  afterEach(() => getDb.mock.restore());

  // Backs /plans/public/signup; must match the admin order from loadByPlanId (#1245).
  it("sorts loadByPlanIds by category, then name", async () => {
    const { proxy, calls } = recordingDb();
    getDb.mock.mockImplementation(() => proxy);
    await new PositionRepo().loadByPlanIds("c1", ["pl1", "pl2"]);
    assert.deepEqual(orderBys(calls), ["categoryName", "name"]);
  });

  it("sorts loadByPlanId by category, then name", async () => {
    const { proxy, calls } = recordingDb();
    getDb.mock.mockImplementation(() => proxy);
    await new PositionRepo().loadByPlanId("c1", "pl1");
    assert.deepEqual(orderBys(calls), ["categoryName", "name"]);
  });
});
