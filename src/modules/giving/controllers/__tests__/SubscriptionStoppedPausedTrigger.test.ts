import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type express from "express";

mock.module("../GivingBaseController.js", { exports: { GivingBaseController: class { public repos: unknown; } } });
mock.module("../../../../shared/helpers/Permissions.js", { exports: { Permissions: { donations: { edit: "e", view: "v", viewSummary: "vs" } } } });

type AnyFn = (...args: unknown[]) => unknown;
const calls: string[] = [];
const gatewayService = {
  getGatewayForChurch: mock.fn<AnyFn>(),
  verifySubscriptionOwnership: mock.fn<AnyFn>(),
  cancelSubscription: mock.fn<AnyFn>(),
  pauseSubscription: mock.fn<AnyFn>(),
  resumeSubscription: mock.fn<AnyFn>()
};
mock.module("../../../../shared/helpers/GatewayService.js", { exports: { GatewayService: gatewayService } });

const { InternalEventBus } = await import("../../../../shared/events/InternalEventBus.js");
const { SubscriptionController } = await import("../SubscriptionController.js");
const { SubscriptionFundController } = await import("../SubscriptionFundController.js");

const published: { churchId: string; event: string; payload: unknown }[] = [];
InternalEventBus.subscribe(async (churchId, event, payload) => { published.push({ churchId, event, payload }); });

type Au = { id?: string; personId?: string; churchId: string; checkAccess: () => boolean };
const staff: Au = { id: "U1", personId: "PER9", churchId: "CHU1", checkAccess: () => true };
const subscription = { id: "sub_1", churchId: "CHU1", personId: "PER1", customerId: "cus_1", currency: "usd" };
const fundRows = [{ id: "SF1", churchId: "CHU1", subscriptionId: "sub_1", fundId: "FUN1", amount: 20 }, { id: "SF2", churchId: "CHU1", subscriptionId: "sub_1", fundId: "FUN2", amount: 10 }];

const makeRepos = (row: unknown = subscription) => ({
  subscription: { load: mock.fn<AnyFn>(async () => row), delete: mock.fn<AnyFn>(async () => { calls.push("subscription.delete"); }) },
  subscriptionFunds: {
    loadBySubscriptionId: mock.fn<AnyFn>(async () => fundRows),
    deleteBySubscriptionId: mock.fn<AnyFn>(async () => { calls.push("subscriptionFunds.delete"); })
  },
  customer: { load: mock.fn<AnyFn>(async () => ({ provider: "stripe" })) },
  gateway: {}
});

const wire = <T extends object>(controller: T, repos: unknown, au: Au = staff) => Object.assign(controller, {
  repos,
  actionWrapper: (_req: express.Request, _res: express.Response, action: (a: Au) => unknown) => action(au),
  json: (obj: unknown, status?: number) => ({ obj, status })
});

const req = { query: {}, body: {} } as unknown as express.Request<{}, {}, never>;
const res = {} as express.Response;
const success = { obj: { success: true }, status: undefined as number | undefined };

beforeEach(() => {
  published.length = 0;
  calls.length = 0;
  gatewayService.getGatewayForChurch = mock.fn<AnyFn>(async () => ({ id: "GAT1", churchId: "CHU1", provider: "stripe" }));
  gatewayService.verifySubscriptionOwnership = mock.fn<AnyFn>(async () => false);
  gatewayService.cancelSubscription = mock.fn<AnyFn>(async () => { calls.push("gateway.cancel"); });
  gatewayService.pauseSubscription = mock.fn<AnyFn>(async () => undefined);
  gatewayService.resumeSubscription = mock.fn<AnyFn>(async () => undefined);
  mock.method(console, "error", () => undefined);
});

describe("pausing a recurring gift", () => {
  it("announces subscription.paused once, with the donor and funds", async () => {
    const result = await wire(new SubscriptionController(), makeRepos()).pause("sub_1", req, res);

    assert.deepEqual(result, success);
    assert.deepEqual(published, [
      {
        churchId: "CHU1",
        event: "subscription.paused",
        payload: { ...subscription, subscriptionFunds: [{ fundId: "FUN1", amount: 20 }, { fundId: "FUN2", amount: 10 }] }
      }
    ]);
  });

  it("announces nothing when the gateway refuses the pause", async () => {
    gatewayService.pauseSubscription = mock.fn<AnyFn>(async () => { throw new Error("declined"); });
    const result = await wire(new SubscriptionController(), makeRepos()).pause("sub_1", req, res);

    assert.deepEqual(result, { obj: { error: "Subscription pause failed" }, status: 500 });
    assert.deepEqual(published, []);
  });

  it("still succeeds, and announces nothing, for a gift B1 has no record of", async () => {
    const result = await wire(new SubscriptionController(), makeRepos(null)).pause("sub_1", req, res);

    assert.deepEqual(result, success);
    assert.deepEqual(published, []);
  });

  it("still succeeds when the funds cannot be read after the pause", async () => {
    const repos = makeRepos();
    repos.subscriptionFunds.loadBySubscriptionId = mock.fn<AnyFn>(async () => { throw new Error("db down"); });
    const result = await wire(new SubscriptionController(), repos).pause("sub_1", req, res);

    assert.deepEqual(result, success);
  });

  it("announces nothing when the gift is resumed", async () => {
    const result = await wire(new SubscriptionController(), makeRepos()).resume("sub_1", req, res);

    assert.deepEqual(result, success);
    assert.deepEqual(published, []);
  });
});

describe("stopping a recurring gift keeps its funds until the stop is announced", () => {
  it("cancels at the gateway, removes the subscription (which announces it), then removes the fund rows", async () => {
    const result = await wire(new SubscriptionController(), makeRepos()).delete("sub_1", req, res);

    assert.deepEqual(result, success);
    assert.deepEqual(calls, ["gateway.cancel", "subscription.delete", "subscriptionFunds.delete"]);
  });

  it("keeps the subscription and its fund rows when the gateway refuses the cancel", async () => {
    gatewayService.cancelSubscription = mock.fn<AnyFn>(async () => { throw new Error("declined"); });
    const result = await wire(new SubscriptionController(), makeRepos()).delete("sub_1", req, res);

    assert.deepEqual(result, { obj: { error: "Subscription cancellation failed" }, status: 500 });
    assert.deepEqual(calls, []);
  });

  it("still succeeds when the fund rows cannot be removed", async () => {
    const repos = makeRepos();
    repos.subscriptionFunds.deleteBySubscriptionId = mock.fn<AnyFn>(async () => { throw new Error("db down"); });
    const result = await wire(new SubscriptionController(), repos).delete("sub_1", req, res);

    assert.deepEqual(result, success);
  });

  it("the fund-row endpoint leaves the rows while the subscription is still there", async () => {
    const result = await wire(new SubscriptionFundController(), makeRepos()).deleteBySubscriptionId("sub_1", req, res);

    assert.deepEqual(result, { obj: {}, status: undefined });
    assert.deepEqual(calls, []);
  });

  it("the fund-row endpoint removes the rows once the subscription is gone", async () => {
    const result = await wire(new SubscriptionFundController(), makeRepos(null)).deleteBySubscriptionId("sub_1", req, res);

    assert.deepEqual(result, { obj: {}, status: undefined });
    assert.deepEqual(calls, ["subscriptionFunds.delete"]);
  });

  it("the fund-row endpoint lets the donor in and refuses anyone else without donations edit", async () => {
    const donor: Au = { ...staff, personId: "PER1", checkAccess: () => false };
    const other: Au = { ...staff, personId: "PER2", checkAccess: () => false };

    assert.deepEqual(await wire(new SubscriptionFundController(), makeRepos(), donor).deleteBySubscriptionId("sub_1", req, res), { obj: {}, status: undefined });
    assert.deepEqual(await wire(new SubscriptionFundController(), makeRepos(), other).deleteBySubscriptionId("sub_1", req, res), { obj: null, status: 401 });
    assert.deepEqual(calls, []);
  });
});
