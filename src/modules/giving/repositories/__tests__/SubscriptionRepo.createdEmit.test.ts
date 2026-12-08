import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type { SubscriptionFund } from "../../models/index.js";
import { assertCalledWith, objectContains } from "../../../../__tests__/assertHelpers.js";

const calls: string[] = [];
const execute = mock.fn(async () => { calls.push("insert"); });
const db = { insertInto: () => ({ values: () => ({ execute }) }) };
mock.module("../../db/index.js", { exports: { getDb: () => db } });
const emitMock = mock.fn(async (..._args: unknown[]) => { calls.push("emit"); });
mock.module("../../../../shared/webhooks/index.js", { exports: { WebhookDispatcher: { emit: emitMock } } });
const fundSaveMock = mock.fn(async (sf: SubscriptionFund) => { calls.push("fund:" + sf.fundId); return sf; });
mock.module("../SubscriptionFundsRepo.js", { exports: { SubscriptionFundsRepo: class { save = fundSaveMock; } } });

const { SubscriptionRepo } = await import("../SubscriptionRepo.js");

describe("SubscriptionRepo.save", () => {
  beforeEach(() => { calls.length = 0; emitMock.mock.resetCalls(); fundSaveMock.mock.resetCalls(); });

  it("writes the fund rows, then fires subscription.created once", async () => {
    const interval = { interval_count: 1, interval: "month" };
    const saved = await new SubscriptionRepo().save(
      { id: "sub_1", churchId: "c1", personId: "p1", customerId: "cus_1", amount: 75, interval },
      [{ fundId: "f1", amount: 50 }, { fundId: "f2", amount: 25 }]
    );

    assert.deepEqual(calls, ["insert", "fund:f1", "fund:f2", "emit"]);
    assertCalledWith(fundSaveMock, { churchId: "c1", subscriptionId: "sub_1", fundId: "f1", amount: 50 });
    assert.equal(emitMock.mock.callCount(), 1);
    // toHaveBeenCalledWith("c1", "subscription.created", objectContaining({ ..., subscriptionFunds: [objectContaining, objectContaining] }))
    const matches = emitMock.mock.calls.some(({ arguments: args }) => {
      if (args.length !== 3 || args[0] !== "c1" || args[1] !== "subscription.created") return false;
      const payload = args[2] as { subscriptionFunds?: unknown[] };
      return objectContains(payload, { id: "sub_1", personId: "p1", amount: 75, interval })
        && Array.isArray(payload.subscriptionFunds) && payload.subscriptionFunds.length === 2
        && objectContains(payload.subscriptionFunds[0], { fundId: "f1" }) && objectContains(payload.subscriptionFunds[1], { fundId: "f2" });
    });
    assert.ok(matches, `expected a subscription.created emit, got ${JSON.stringify(emitMock.mock.calls.map((c) => c.arguments))}`);
    assert.equal(saved.id, "sub_1");
  });
});
