import "reflect-metadata";
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import type express from "express";
import type { DonateController as DonateControllerType } from "../DonateController.js";

type AnyFn = (...args: unknown[]) => unknown;
mock.module("../../../../shared/modules/index.js", { exports: { getContentModuleGateway: () => ({ hasRegistrationPayment: async () => false }), getMembershipModuleGateway: () => ({ loadChurch: async (): Promise<null> => null, loadCampusTimeZone: async (): Promise<null> => null }) } });
mock.module("../GivingBaseController.js", { exports: { GivingBaseController: class { public repos: unknown; } } });
mock.module("../../../../shared/helpers/Permissions.js", { exports: { Permissions: { donations: { edit: "e", view: "v" } } } });
mock.module("../../../../shared/helpers/Environment.js", { exports: { Environment: { appEnv: "dev", membershipApi: "http://test" } } });
mock.module("../../../../shared/helpers/TransactionalEmailHelper.js", { exports: { TransactionalEmailHelper: { sendTemplatedEmail: mock.fn() } } });
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: undefined, CurrencyHelper: { formatCurrencyWithLocale: (a: number) => String(a) } } });
mock.module("axios", { exports: { default: { post: mock.fn(), get: mock.fn() } } });

const gatewayService = { getGatewayForChurch: mock.fn<AnyFn>(), calculateFees: mock.fn<AnyFn>() };
mock.module("../../../../shared/helpers/GatewayService.js", { exports: { GatewayService: gatewayService } });
mock.module("../../helpers/DonationRateLimiter.js", { exports: { DonationRateLimiter: { allow: mock.fn(), recordDecline: mock.fn() } } });

const { DonateController } = await import("../DonateController.js");

type FeeBody = { type?: string; provider?: string; gatewayId?: string; amount: number; currency?: string };

function makeController() {
  const controller = new DonateController();
  Object.assign(controller, {
    repos: { gateway: {} },
    actionWrapperAnon: (_req: express.Request, _res: express.Response, action: () => unknown) => action(),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return controller;
}

const fee = (controller: DonateControllerType, body: FeeBody) =>
  controller.calculateFee({ body, query: { churchId: "CHU1" } } as unknown as express.Request<{}, {}, FeeBody>, {} as express.Response) as Promise<{ calculatedFee: number }>;

const paymentTypeSent = () => {
  assert.equal(gatewayService.calculateFees.mock.callCount(), 1);
  return gatewayService.calculateFees.mock.calls[0].arguments[4];
};

beforeEach(() => {
  gatewayService.getGatewayForChurch = mock.fn<AnyFn>(async () => ({ id: "GAT1", churchId: "CHU1", provider: "stripe", currency: "usd" }));
  gatewayService.calculateFees = mock.fn<AnyFn>(async (_g: unknown, _a: unknown, _c: unknown, _cur: unknown, paymentType: unknown) => (paymentType === "bank" ? 0.81 : 3.3));
});
afterEach(() => mock.restoreAll());

describe("DonateController.calculateFee payment type", () => {
  it("charges a bank gift the ACH fee when the form names the gateway", async () => {
    const result = await fee(makeController(), { provider: "stripe", type: "ach", amount: 100 });
    assert.equal(paymentTypeSent(), "bank");
    assert.equal(result.calculatedFee, 0.81);
  });

  it("charges a gift with no type the card fee", async () => {
    await fee(makeController(), { provider: "stripe", amount: 100 });
    assert.equal(paymentTypeSent(), "card");
  });

  it("charges a card gift the card fee", async () => {
    await fee(makeController(), { gatewayId: "GAT1", type: "creditCard", amount: 100 });
    assert.equal(paymentTypeSent(), "card");
  });

  it("asks an ACH gateway for the bank fee on the legacy type-only path", async () => {
    await fee(makeController(), { type: "ach", amount: 100 });
    assert.equal(paymentTypeSent(), "bank");
  });
});
