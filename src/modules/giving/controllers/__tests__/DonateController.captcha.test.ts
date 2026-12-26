import "reflect-metadata";
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import type express from "express";
import type { ChargeRequest } from "../types.js";
import type { DonateController as DonateControllerType } from "../DonateController.js";

type AnyFn = (...args: unknown[]) => unknown;
const env = { appEnv: "dev", membershipApi: "http://test", jwtSecret: "test-secret", captchaEnforce: true, googleRecaptchaSecretKey: "k", isDevLikeEnvironment: () => false };
mock.module("../../../../shared/modules/index.js", { exports: { getContentModuleGateway: () => ({ hasRegistrationPayment: async () => false }), getMembershipModuleGateway: () => ({ loadChurch: async (): Promise<null> => null, loadCampusTimeZone: async (): Promise<null> => null }) } });
mock.module("../GivingBaseController.js", { exports: { GivingBaseController: class { public repos: unknown; } } });
mock.module("../../../../shared/helpers/Permissions.js", { exports: { Permissions: { donations: { edit: "e", view: "v" } } } });
mock.module("../../../../shared/helpers/Environment.js", { exports: { Environment: env } });
mock.module("../../../../shared/helpers/TransactionalEmailHelper.js", { exports: { TransactionalEmailHelper: { sendTemplatedEmail: mock.fn() } } });
// UniqueIdHelper: EventLogRepo (loaded through DonateController) imports it; Jest's factory mock gave it undefined too.
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: undefined, CurrencyHelper: { formatCurrencyWithLocale: (a: number) => String(a) } } });
const axios = { post: mock.fn<AnyFn>(), get: mock.fn<AnyFn>() };
mock.module("axios", { exports: { default: axios } });

const gatewayService = {
  getGatewayForChurch: mock.fn<AnyFn>(),
  getProviderCapabilities: mock.fn<AnyFn>(),
  createOrder: mock.fn<AnyFn>(),
  createSubscription: mock.fn<AnyFn>(),
  prepareCharge: mock.fn<AnyFn>(),
  processCharge: mock.fn<AnyFn>(),
  logsDonationsImmediately: mock.fn<AnyFn>(),
  getCustomerCreatedAt: mock.fn<AnyFn>()
};
// The controller reads GatewayService.<fn> at call time, so beforeEach can swap in fresh mocks (jest's mockReset).
mock.module("../../../../shared/helpers/GatewayService.js", { exports: { GatewayService: gatewayService } });
mock.module("../../helpers/DonationRateLimiter.js", { exports: { DonationRateLimiter: { allow: mock.fn(async () => true), recordDecline: mock.fn() } } });

const { DonateController } = await import("../DonateController.js");

type Au = { id?: string; personId?: string; churchId: string; checkAccess: () => boolean };
type Result = { obj?: { error?: string }; status?: number; response?: string; pass?: string };

const guest: Au = { churchId: "", checkAccess: () => false };
const signedIn: Au = { id: "U1", personId: "PER1", churchId: "CHU1", checkAccess: () => false };

function makeController(au: Au = guest) {
  const controller = new DonateController();
  Object.assign(controller, {
    repos: { gateway: {}, fund: { load: mock.fn(async (_c: string, id: string) => ({ id })) }, customer: { load: mock.fn() } },
    actionWrapper: (_req: express.Request, _res: express.Response, action: (a: Au) => unknown) => action(au),
    actionWrapperAnon: (_req: express.Request, _res: express.Response, action: () => unknown) => action(),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return controller;
}

// Each endpoint posts a body and resolves to the handler's result.
const call = async (action: (req: express.Request, res: express.Response) => Promise<unknown>, body: unknown) => (await action({ body } as express.Request, {} as express.Response)) as Result;
const charge = (controller: DonateControllerType, body: ChargeRequest) => call((req, res) => controller.charge(req, res), body);
const captchaVerify = (body: unknown) => {
  const controller = makeController();
  return call((req, res) => controller.captchaVerify(req, res), body);
};

const chargeBody = (extra: Partial<ChargeRequest> = {}): ChargeRequest => ({
  provider: "stripe",
  churchId: "CHU1",
  amount: 25,
  id: "pm_1",
  type: "card",
  funds: [{ id: "FUN1", amount: 25 }],
  person: { id: "", email: "donor@example.com", name: "Donald Clark" },
  ...extra
});

async function getPass(churchId = "CHU1") {
  axios.post.mock.mockImplementation(async () => ({ data: { success: true, hostname: "grace.b1.church" } }));
  const result = await captchaVerify({ token: "t", churchId });
  return result.pass;
}

beforeEach(() => {
  env.captchaEnforce = true;
  for (const key of Object.keys(gatewayService) as (keyof typeof gatewayService)[]) gatewayService[key] = mock.fn<AnyFn>();
  gatewayService.getGatewayForChurch.mock.mockImplementation(async () => ({ id: "GAT1", churchId: "CHU1", provider: "stripe", currency: "usd" }));
  gatewayService.getProviderCapabilities.mock.mockImplementation(() => ({ supportsOrders: true, supportsSubscriptions: true }));
  gatewayService.createOrder.mock.mockImplementation(async () => ({ id: "ORD1", status: "CREATED" }));
  gatewayService.getCustomerCreatedAt.mock.mockImplementation(async () => new Date());
  gatewayService.processCharge.mock.mockImplementation(async () => ({ success: true, data: { id: "pi_1", status: "succeeded" } }));
  gatewayService.logsDonationsImmediately.mock.mockImplementation(() => false);
  mock.method(console, "warn", () => {});
});
afterEach(() => mock.restoreAll());

describe("DonateController captcha gate for guest gifts", () => {
  it("hands out a signed pass when Google says the giver is human", async () => {
    const pass = await getPass();
    assert.equal(typeof pass, "string");
    assert.equal(pass.split(".").length, 2);
  });

  it("hands out no pass to a robot", async () => {
    axios.post.mock.mockImplementation(async () => ({ data: { success: false } }));
    const result = await captchaVerify({ token: "t", churchId: "CHU1" });
    assert.equal(result.response, "robot");
    assert.equal(result.pass, undefined);
  });

  it("sends the token to Google as one encoded value", async () => {
    axios.post.mock.mockImplementation(async () => ({ data: { success: false } }));
    await captchaVerify({ token: "t&secret=other", churchId: "CHU1" });
    const url = new URL(axios.post.mock.calls[axios.post.mock.calls.length - 1].arguments[0] as string);
    assert.deepEqual(url.searchParams.getAll("secret"), ["k"]);
    assert.equal(url.searchParams.get("response"), "t&secret=other");
  });

  it("calls a token that is not a string a robot without asking Google", async () => {
    axios.post.mock.resetCalls();
    const result = await captchaVerify({ token: { a: 1 }, churchId: "CHU1" });
    assert.equal(result.response, "robot");
    assert.equal(axios.post.mock.callCount(), 0);
  });

  it("refuses a guest charge with no captcha pass", async () => {
    const result = await charge(makeController(), chargeBody());
    assert.equal(result.status, 403);
    assert.equal(result.obj.error, "Captcha verification required");
    assert.equal(gatewayService.processCharge.mock.callCount(), 0);
  });

  it("treats a login that belongs to no church as a guest", async () => {
    const result = await charge(makeController({ id: "U9", churchId: "", checkAccess: () => false }), chargeBody());
    assert.equal(result.status, 403);
    assert.equal(gatewayService.processCharge.mock.callCount(), 0);
  });

  it("charges a guest who passed the captcha, without forwarding the pass", async () => {
    const pass = await getPass();
    await charge(makeController(), chargeBody({ captchaPass: pass }));
    assert.notEqual(gatewayService.processCharge.mock.callCount(), 0);
    assert.equal((gatewayService.processCharge.mock.calls[0].arguments[1] as ChargeRequest).captchaPass, undefined);
  });

  it("refuses a pass issued for a different church", async () => {
    const pass = await getPass("CHU2");
    const result = await charge(makeController(), chargeBody({ captchaPass: pass }));
    assert.equal(result.status, 403);
  });

  it("refuses a guest PayPal order with no captcha pass", async () => {
    const controller = makeController();
    const result = await call((req, res) => controller.createOrder(req, res), { churchId: "CHU1", provider: "paypal", amount: 25 });
    assert.equal(result.status, 403);
    assert.equal(gatewayService.createOrder.mock.callCount(), 0);
  });

  it("refuses a guest subscription with no captcha pass", async () => {
    const controller = makeController();
    const result = await call((req, res) => controller.subscribe(req, res), { ...chargeBody(), interval: "month" });
    assert.equal(result.status, 403);
    assert.equal(gatewayService.createSubscription.mock.callCount(), 0);
  });

  it("does not ask signed-in givers for a captcha", async () => {
    await charge(makeController(signedIn), chargeBody({ person: { id: "PER1", email: "d@example.com" } }));
    assert.notEqual(gatewayService.processCharge.mock.callCount(), 0);
  });

  it("changes nothing while CAPTCHA_ENFORCE is off", async () => {
    env.captchaEnforce = false;
    await charge(makeController(), chargeBody());
    assert.notEqual(gatewayService.processCharge.mock.callCount(), 0);
  });
});
