import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";

let rows: Record<string, unknown>[] = [];
mock.module("kysely", { exports: { sql: () => ({ execute: async () => ({ rows }) }) } });
mock.module("../../db/index.js", { exports: { getDb: mock.fn() } });
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: { shortId: () => "x" } } });

const { SubscriptionFundsRepo } = await import("../SubscriptionFundsRepo.js");

describe("SubscriptionFundsRepo.loadForSubscriptionLog", () => {
  it("returns every fund of a split recurring gift, swapping only a removed fund for the general fund", async () => {
    rows = [
      { id: "sf1", fundId: "f1", amount: 60, name: "Missions", removed: false },
      { id: "sf2", fundId: "f2", amount: 40, name: "Old", removed: true }
    ];
    const repo = new SubscriptionFundsRepo();
    const getOrCreateGeneral = mock.method(repo["fundRepository"], "getOrCreateGeneral", async () => ({ id: "gen", name: "(General Fund)" }));
    const result = await repo.loadForSubscriptionLog("C1", "sub_1");
    assert.deepEqual(result, [
      { id: "sf1", fundId: "f1", amount: 60, name: "Missions" },
      { id: "sf2", fundId: "gen", amount: 40, name: "(General Fund)" }
    ]);
    assert.equal(getOrCreateGeneral.mock.callCount(), 1);
  });

  it("does not create a general fund when every fund is live", async () => {
    rows = [{ id: "sf1", fundId: "f1", amount: 25, name: "Missions", removed: false }];
    const repo = new SubscriptionFundsRepo();
    const getOrCreateGeneral = mock.method(repo["fundRepository"], "getOrCreateGeneral", async () => undefined);
    assert.deepEqual(await repo.loadForSubscriptionLog("C1", "sub_1"), [{ id: "sf1", fundId: "f1", amount: 25, name: "Missions" }]);
    assert.equal(getOrCreateGeneral.mock.callCount(), 0);
  });
});
