import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type express from "express";
import type { SubscribeRequest, SubscriptionUpdateRequest } from "../types.js";
import { objectContains } from "../../../../__tests__/assertHelpers.js";
import { isDeepStrictEqual } from "node:util";

mock.module("../../../../shared/modules/index.js", { exports: { getContentModuleGateway: () => ({ hasRegistrationPayment: async () => false }), getMembershipModuleGateway: () => ({ loadChurch: async (): Promise<null> => null, loadCampusTimeZone: async (): Promise<null> => null }) } });
mock.module("../GivingBaseController.js", { exports: { GivingBaseController: class { public repos: unknown; } } });
mock.module("../../../../shared/helpers/Permissions.js", { exports: { Permissions: { donations: { edit: "e", view: "v" } } } });
mock.module("../../../../shared/helpers/Environment.js", { exports: { Environment: { appEnv: "dev", membershipApi: "http://test" } } });
mock.module("../../../../shared/helpers/TransactionalEmailHelper.js", { exports: { TransactionalEmailHelper: { sendTemplatedEmail: mock.fn() } } });
// UniqueIdHelper: EventLogRepo (loaded through DonateController) imports it; Jest's factory mock gave it undefined too.
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: undefined, CurrencyHelper: { formatCurrencyWithLocale: (a: number) => String(a) }, EncryptionHelper: {} } });
mock.module("axios", { exports: { default: { post: mock.fn(), get: mock.fn() } } });

type AnyFn = (...args: unknown[]) => unknown;
const gatewayService = {
  getGatewayForChurch: mock.fn<AnyFn>(),
  getProviderCapabilities: mock.fn<AnyFn>(),
  prepareSubscription: mock.fn<AnyFn>(),
  createSubscription: mock.fn<AnyFn>(),
  finalizeSubscription: mock.fn<AnyFn>(),
  updateSubscription: mock.fn<AnyFn>(),
  verifySubscriptionOwnership: mock.fn<AnyFn>()
};
// The controllers read GatewayService.<fn> at call time, so beforeEach can swap in fresh mocks (jest's mockReset).
mock.module("../../../../shared/helpers/GatewayService.js", { exports: { GatewayService: gatewayService } });

const { DonateController } = await import("../DonateController.js");
const { SubscriptionController } = await import("../SubscriptionController.js");

type Au = { id?: string; personId?: string; churchId: string; checkAccess: () => boolean };
const au: Au = { id: "U1", personId: "PER1", churchId: "CHU1", checkAccess: () => true };
const gateway = { id: "GAT1", churchId: "CHU1", provider: "stripe", currency: "usd" };

const wire = <T extends object>(controller: T, repos: Record<string, unknown>, extra: Record<string, unknown> = {}) => Object.assign(controller, {
  repos,
  actionWrapper: (_req: express.Request, _res: express.Response, action: (a: Au) => unknown) => action(au),
  json: (obj: unknown, status: number) => ({ obj, status }),
  ...extra
});

beforeEach(() => {
  for (const key of Object.keys(gatewayService) as (keyof typeof gatewayService)[]) gatewayService[key] = mock.fn<AnyFn>();
  gatewayService.getGatewayForChurch.mock.mockImplementation(async () => gateway);
  gatewayService.getProviderCapabilities.mock.mockImplementation(() => ({ supportsSubscriptions: true }));
  gatewayService.createSubscription.mock.mockImplementation(async () => ({ success: true, subscriptionId: "sub_1", data: { status: "active" } }));
  gatewayService.finalizeSubscription.mock.mockImplementation(async () => "cus_1");
  gatewayService.updateSubscription.mock.mockImplementation(async () => ({ id: "sub_1" }));
});

describe("subscription.created fires once per new recurring gift", () => {
  it("saves a new subscription with its funds, amount and frequency in one call", async () => {
    const save = mock.fn(async (s: unknown, ..._rest: unknown[]) => s);
    const controller = wire(new DonateController(), { subscription: { save }, subscriptionFunds: { save: mock.fn() } }, {
      getGateway: async () => gateway,
      validateFundIds: async (): Promise<null> => null,
      savedMethodAllowed: async () => true,
      receiptContext: async (): Promise<null> => null
    });
    const interval = { interval_count: 1, interval: "month" };
    const body = {
      provider: "stripe",
      churchId: "CHU1",
      amount: 30,
      id: "pm_1",
      customerId: "cus_1",
      type: "card",
      interval,
      funds: [{ id: "FUN1", amount: 20 }, { id: "FUN2", amount: 10 }],
      person: { id: "PER1", email: "donor@example.com", name: "Donald Clark" }
    } as unknown as SubscribeRequest;

    await controller.subscribe({ body } as express.Request<{}, {}, SubscribeRequest>, {} as express.Response);

    assert.equal(save.mock.callCount(), 1);
    // toHaveBeenCalledWith(objectContaining({...}), [funds])
    assert.ok(save.mock.calls.some(({ arguments: args }) => args.length === 2
      && objectContains(args[0], { id: "sub_1", churchId: "CHU1", personId: "PER1", customerId: "cus_1", amount: 30, interval })
      && isDeepStrictEqual(args[1], [{ fundId: "FUN1", amount: 20 }, { fundId: "FUN2", amount: 10 }])), JSON.stringify(save.mock.calls.map((c) => c.arguments)));
  });

  it("never saves (so never fires) when an existing subscription is updated", async () => {
    const save = mock.fn();
    const controller = wire(new SubscriptionController(), {
      subscription: { save, load: mock.fn(async () => ({ id: "sub_1", churchId: "CHU1", personId: "PER1", customerId: "cus_1" })) },
      customer: { load: mock.fn() },
      gateway: {}
    });
    const body = [{ id: "sub_1", provider: "stripe", plan: { amount: 5000 } }] as unknown as SubscriptionUpdateRequest[];

    await controller.save({ body } as express.Request<{}, {}, SubscriptionUpdateRequest[]>, {} as express.Response);

    assert.equal(gatewayService.updateSubscription.mock.callCount(), 1);
    assert.equal(save.mock.callCount(), 0);
  });
});
