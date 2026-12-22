import "reflect-metadata";
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import type express from "express";
import type { ChargeRequest } from "../types.js";
import type { DonateController as DonateControllerType } from "../DonateController.js";

type AnyFn = (...args: unknown[]) => unknown;
mock.module("../../../../shared/modules/index.js", { exports: { getContentModuleGateway: () => ({ hasRegistrationPayment: async () => false }), getMembershipModuleGateway: () => ({ loadChurch: async (): Promise<null> => null, loadCampusTimeZone: async (): Promise<null> => null }) } });
mock.module("../GivingBaseController.js", { exports: { GivingBaseController: class { public repos: unknown; } } });
mock.module("../../../../shared/helpers/Permissions.js", { exports: { Permissions: { donations: { edit: "e", view: "v" } } } });
mock.module("../../../../shared/helpers/Environment.js", { exports: { Environment: { appEnv: "dev", membershipApi: "http://test" } } });
mock.module("../../../../shared/helpers/TransactionalEmailHelper.js", { exports: { TransactionalEmailHelper: { sendTemplatedEmail: mock.fn() } } });
// UniqueIdHelper: EventLogRepo (loaded through DonateController) imports it; Jest's factory mock gave it undefined too.
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: undefined, CurrencyHelper: { formatCurrencyWithLocale: (a: number) => String(a) } } });
mock.module("axios", { exports: { default: { post: mock.fn(), get: mock.fn() } } });

const gatewayService = {
  getGatewayForChurch: mock.fn<AnyFn>(),
  prepareCharge: mock.fn<AnyFn>(),
  processCharge: mock.fn<AnyFn>(),
  logsDonationsImmediately: mock.fn<AnyFn>(),
  logEvent: mock.fn<AnyFn>(),
  logDonation: mock.fn<AnyFn>(),
  getProviderCapabilities: mock.fn<AnyFn>(),
  createOrder: mock.fn<AnyFn>(),
  getCustomerCreatedAt: mock.fn<AnyFn>()
};
// The controller reads these objects' members at call time, so beforeEach can swap in fresh mocks (jest's mockReset).
mock.module("../../../../shared/helpers/GatewayService.js", { exports: { GatewayService: gatewayService } });
const rateLimiter = { allow: mock.fn<AnyFn>(), recordDecline: mock.fn<AnyFn>() };
mock.module("../../helpers/DonationRateLimiter.js", { exports: { DonationRateLimiter: rateLimiter } });

const { DonateController } = await import("../DonateController.js");

type JsonResult = { obj: { error?: string }; status: number };
type Au = { id?: string; personId?: string; churchId: string; checkAccess: () => boolean };
type Sent = { person: { id: string }; anonymous?: boolean; funds?: unknown };

function makeController(extraRepos: Record<string, unknown> = {}) {
  const controller = new DonateController();
  const au: Au = { churchId: "CHU1", checkAccess: () => true };
  Object.assign(controller, {
    repos: { gateway: {}, fund: { load: mock.fn(async (_c: string, id: string) => (id === "FUN1" ? { id } : null)) }, customer: { load: mock.fn() }, ...extraRepos },
    actionWrapper: (_req: express.Request, _res: express.Response, action: (a: Au) => unknown) => action(au),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return controller;
}

const charge = async (controller: DonateControllerType, body: ChargeRequest) => (await controller.charge({ body } as express.Request, {} as express.Response)) as JsonResult;

function chargeBody(extra: Partial<ChargeRequest> = {}): ChargeRequest {
  return {
    provider: "stripe",
    churchId: "CHU1",
    amount: 25,
    id: "pm_1",
    type: "card",
    funds: [{ id: "FUN1", amount: 25 }],
    person: { id: "PER1", email: "donor@example.com", name: "Donald Clark" },
    church: { name: "Grace", subDomain: "grace" },
    ...extra
  };
}

beforeEach(() => {
  for (const key of Object.keys(gatewayService) as (keyof typeof gatewayService)[]) gatewayService[key] = mock.fn<AnyFn>();
  gatewayService.getGatewayForChurch.mock.mockImplementation(async () => ({ id: "GAT1", churchId: "CHU1", provider: "stripe", currency: "usd" }));
  gatewayService.getCustomerCreatedAt.mock.mockImplementation(async () => new Date());
  rateLimiter.allow = mock.fn<AnyFn>(async () => true);
  rateLimiter.recordDecline = mock.fn<AnyFn>();
  gatewayService.processCharge.mock.mockImplementation(async () => ({ success: true, data: { id: "pi_1", status: "succeeded" } }));
  gatewayService.logsDonationsImmediately.mock.mockImplementation(() => false);
  mock.method(console, "warn", () => {});
});
afterEach(() => mock.restoreAll());

describe("DonateController.charge anonymous gifts", () => {
  it("strips the donor identity so no person is attached to the gift", async () => {
    const controller = makeController();
    await charge(controller, chargeBody({ anonymous: true, customerId: "cus_1" }));

    const sent = gatewayService.processCharge.mock.calls[0].arguments[1] as Sent;
    assert.deepEqual(sent.person, { id: "", email: "donor@example.com", name: "" });
    assert.equal(sent.anonymous, true);
  });

  it("keeps the donor identity on a normal gift", async () => {
    const controller = makeController();
    await charge(controller, chargeBody());

    const sent = gatewayService.processCharge.mock.calls[0].arguments[1] as Sent;
    assert.deepEqual(sent.person, { id: "PER1", email: "donor@example.com", name: "Donald Clark" });
  });

  it("tells providers that log immediately the gift is anonymous", async () => {
    gatewayService.logsDonationsImmediately.mock.mockImplementation(() => true);
    const controller = makeController();
    await charge(controller, chargeBody({ anonymous: true, provider: "paystack" }));

    const logged = gatewayService.logDonation.mock.calls[0].arguments[2] as Sent;
    assert.equal(logged.anonymous, true);
    assert.equal(logged.person.id, "");
    assert.deepEqual(logged.funds, [{ id: "FUN1", amount: 25 }]);
  });
});

describe("DonateController.charge guest safeguards", () => {
  it("refuses a Stripe customer the guest did not just create", async () => {
    gatewayService.getCustomerCreatedAt.mock.mockImplementation(async () => new Date(Date.now() - 3 * 60 * 60 * 1000));
    const result = await charge(makeController(), chargeBody({ customerId: "cus_victim" }));
    assert.equal(result.status, 403);
    assert.equal(gatewayService.processCharge.mock.callCount(), 0);
  });

  it("accepts the customer minted moments ago by /addcard", async () => {
    await charge(makeController(), chargeBody({ customerId: "cus_new" }));
    assert.notEqual(gatewayService.processCharge.mock.callCount(), 0);
  });

  it("returns 429 once the guest is rate limited", async () => {
    rateLimiter.allow.mock.mockImplementation(async () => false);
    const result = await charge(makeController(), chargeBody());
    assert.equal(result.status, 429);
    assert.equal(gatewayService.processCharge.mock.callCount(), 0);
  });

  it("counts a declined guest charge", async () => {
    gatewayService.processCharge.mock.mockImplementation(async () => ({ success: false, data: { error: "declined" } }));
    await charge(makeController(), chargeBody());
    assert.notEqual(rateLimiter.recordDecline.mock.callCount(), 0);
  });

  it("rejects funds that are not in the church", async () => {
    const result = await charge(makeController(), chargeBody({ funds: [{ id: "OTHER", amount: 25 }] }));
    assert.equal(result.status, 400);
  });

  it("sends no receipt for a reference that was already recorded", async () => {
    gatewayService.processCharge.mock.mockImplementation(async () => ({ success: true, data: { status: "succeeded", alreadyRecorded: true } }));
    const controller = makeController();
    const receiptContext = mock.fn();
    Object.assign(controller, { receiptContext });
    await charge(controller, chargeBody({ provider: "paystack", id: "ref_1" }));
    assert.equal(receiptContext.mock.callCount(), 0);
  });
});

describe("DonateController.charge saved methods for signed-in donors", () => {
  const signedIn = (controller: DonateControllerType) => {
    const au: Au = { id: "U1", personId: "PER1", churchId: "CHU1", checkAccess: () => false };
    return Object.assign(controller, { actionWrapper: (_req: express.Request, _res: express.Response, action: (a: Au) => unknown) => action(au) });
  };
  const vaultRepos = (personId: string) => ({
    gatewayPaymentMethod: { loadByExternalId: mock.fn(async () => ({ customerId: "V1" })) },
    customer: { load: mock.fn(async () => ({ id: "V1", personId })) }
  });

  it("refuses a Kingdom Funding vault that belongs to someone else", async () => {
    gatewayService.getGatewayForChurch.mock.mockImplementation(async () => ({ id: "GAT1", churchId: "CHU1", provider: "kingdomfunding", currency: "usd" }));
    const controller = signedIn(makeController(vaultRepos("VICTIM")));
    const result = await charge(controller, chargeBody({ provider: "kingdomfunding", id: "123456" }));
    assert.equal(result.status, 403);
    assert.equal(gatewayService.processCharge.mock.callCount(), 0);
  });

  it("charges the donor's own Kingdom Funding vault", async () => {
    gatewayService.getGatewayForChurch.mock.mockImplementation(async () => ({ id: "GAT1", churchId: "CHU1", provider: "kingdomfunding", currency: "usd" }));
    const controller = signedIn(makeController(vaultRepos("PER1")));
    await charge(controller, chargeBody({ provider: "kingdomfunding", id: "123456" }));
    assert.notEqual(gatewayService.processCharge.mock.callCount(), 0);
  });
});

describe("DonateController registration safeguards", () => {
  it("does not let a donor mark a gift as a registration payment", async () => {
    await charge(makeController(), chargeBody({ registration: { id: "REG1", kind: "signup" }, orderId: "registration-signup-REG1" }));
    const sent = gatewayService.processCharge.mock.calls[0].arguments[1] as ChargeRequest;
    assert.equal(sent.registration, undefined);
    assert.equal(sent.orderId, undefined);
  });

  it("logs the event only after the gift, so a failed save can still be recorded by the webhook", async () => {
    gatewayService.logsDonationsImmediately.mock.mockImplementation(() => true);
    gatewayService.logDonation.mock.mockImplementation(async () => { throw new Error("storage timed out"); });
    const error = mock.method(console, "error", () => {});
    await charge(makeController(), chargeBody());
    error.mock.restore();
    assert.equal(gatewayService.logEvent.mock.callCount(), 0);
  });

  it("orders a registration (no funds) in the gateway's currency and a gift in the requested one", async () => {
    gatewayService.getGatewayForChurch.mock.mockImplementation(async () => ({ id: "GAT1", churchId: "CHU1", provider: "paypal", currency: "eur" }));
    gatewayService.getProviderCapabilities.mock.mockImplementation(() => ({ supportsOrders: true }));
    gatewayService.createOrder.mock.mockImplementation(async () => ({ id: "ORDER1" }));
    const order = (funds: unknown[]) => makeController().createOrder({ body: { churchId: "CHU1", provider: "paypal", amount: 45, currency: "USD", funds } } as express.Request, {} as express.Response);
    await order([]);
    await order([{ id: "FUN1", amount: 45 }]);
    assert.deepEqual(gatewayService.createOrder.mock.calls.map((c) => (c.arguments[1] as { currency: string }).currency), ["EUR", "USD"]);
  });
});
