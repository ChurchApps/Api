import "reflect-metadata";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { beforeEach, describe, it, mock } from "node:test";
import type express from "express";
import { sqliteDb } from "../../../../__tests__/sqliteDb.js";
import { assertObjectContains } from "../../../../__tests__/assertHelpers.js";

// The real donate routes, PawaPay provider and repos over SQLite. PawaPay itself is a stand-in that answers as its v2 docs describe.
const store = sqliteDb(`
  CREATE TABLE gateways (id TEXT PRIMARY KEY, churchId TEXT, provider TEXT, publicKey TEXT, privateKey TEXT, webhookKey TEXT, productId TEXT, payFees INTEGER, currency TEXT, settings TEXT, environment TEXT, createdAt TEXT, updatedAt TEXT);
  CREATE TABLE eventLogs (id TEXT PRIMARY KEY, churchId TEXT, customerId TEXT, provider TEXT, providerId TEXT, status TEXT, eventType TEXT, message TEXT, created TEXT, resolved INTEGER, UNIQUE (churchId, providerId));
  CREATE TABLE donations (id TEXT PRIMARY KEY, churchId TEXT, batchId TEXT, personId TEXT, donationDate TEXT, amount REAL, currency TEXT, method TEXT, methodDetails TEXT, notes TEXT, memo TEXT, entryTime TEXT, enteredBy TEXT, status TEXT, transactionId TEXT);
  CREATE TABLE fundDonations (id TEXT PRIMARY KEY, churchId TEXT, donationId TEXT, fundId TEXT, amount REAL);
  CREATE TABLE donationBatches (id TEXT PRIMARY KEY, churchId TEXT, name TEXT, batchDate TEXT, status TEXT, closedDate TEXT, closedBy TEXT);
`);
const { rows, sqlite } = store;
let nextId = 0;
mock.module("../../db/index.js", { exports: { getDb: () => store.db } });
mock.module("@churchapps/apihelper", {
  exports: {
    UniqueIdHelper: { shortId: () => "id" + ++nextId },
    EncryptionHelper: { decrypt: (v: string) => v },
    DateHelper: { toMysqlDate: (d: Date) => d?.toISOString().slice(0, 19).replace("T", " ") },
    ArrayHelper: {},
    CurrencyHelper: { formatCurrencyWithLocale: (amount: number) => String(amount) }
  }
});
mock.module("../../../../shared/webhooks/index.js", { exports: { WebhookDispatcher: { emit: mock.fn(async () => {}) } } });
mock.module("../../../../shared/events/InternalEventBus.js", { exports: { DONATION_READY: "donation.ready", InternalEventBus: { publish: mock.fn(async () => {}) } } });
const creditRegistrationPayment = mock.fn(async (): Promise<string> => "credited");
mock.module("../../../../shared/modules/index.js", {
  exports: {
    getMembershipModuleGateway: () => ({ loadChurch: async () => ({ timeZone: "Africa/Lusaka", country: "ZM" }), loadCampusTimeZone: async (): Promise<null> => null }),
    getContentModuleGateway: () => ({ creditRegistrationPayment, hasRegistrationPayment: async () => false })
  }
});
mock.module("../GivingBaseController.js", { exports: { GivingBaseController: class {} } });
mock.module("../../../../shared/helpers/Environment.js", { exports: { Environment: { membershipApi: "http://membership", captchaEnforce: true, jwtSecret: "test-secret" } } });
mock.module("../../../../shared/helpers/Permissions.js", { exports: { Permissions: { donations: { edit: "edit" } } } });
const sendTransactional = mock.fn(async (..._args: unknown[]) => {});
mock.module("../../../../shared/helpers/TransactionalEmailHelper.js", { exports: { TransactionalEmailHelper: { sendTransactional, fromAddress: () => "from" } } });
const notify = mock.fn(async () => true);
mock.module("../../helpers/DunningHelper.js", { exports: { DunningHelper: { notify, notifyCanceled: mock.fn(async () => true) } } });
mock.module("../../../../shared/infrastructure/RepoManager.js", { exports: { RepoManager: { getRepos: async () => ({ church: { loadById: async () => ({ id: "CHU1", name: "St. Mark's Church, Lusaka", subDomain: "stmarks" }) }, setting: { loadMulipleChurches: async (): Promise<unknown[]> => [] }, loginAttempt: { loadCount: async () => 0, increment: async () => {} } }) } } });
mock.module("stripe", { exports: { default: class Stripe {} } });

interface Call { method: string; url: string; data?: Record<string, any>; headers: Record<string, string> } // eslint-disable-line @typescript-eslint/no-explicit-any
const pawapay = {
  calls: [] as Call[],
  payments: new Map<string, Record<string, unknown>>(),
  // Next answer to a POST, by path; an Error is thrown.
  answers: new Map<string, unknown>(),
  signedOnly: false
};
const apiError = (status: number, failureCode: string) => Object.assign(new Error("Request failed"), { isAxiosError: true, response: { status, data: { failureReason: { failureCode, failureMessage: "for developers" } } } });
const network = (provider: string, currency: string, deposit: Record<string, unknown> = {}) => ({
  provider,
  displayName: provider.split("_")[0],
  currencies: [{ currency, operationTypes: { DEPOSIT: { authType: "PROVIDER_AUTH", minAmount: "1", maxAmount: "50000", decimalsInAmount: "TWO_PLACES", status: "OPERATIONAL", ...deposit } } }]
});
const request = async (call: Call) => {
  pawapay.calls.push(call);
  if (call.headers.Authorization !== "Bearer token") throw apiError(401, "AUTHENTICATION_ERROR");
  const path = new URL(call.url).pathname.replace("/v2", "");
  const answer = pawapay.answers.get(path);
  if (call.method === "post" && answer) {
    pawapay.answers.delete(path);
    if (answer instanceof Error) throw answer;
    return { data: answer };
  }
  if (path === "/active-conf") {
    return {
      data: {
        signatureConfiguration: { signedRequestsOnly: pawapay.signedOnly },
        countries: [
          { country: "ZMB", prefix: "260", displayName: { en: "Zambia" }, providers: [network("MTN_MOMO_ZMB", "ZMW"), network("ZAMTEL_ZMB", "ZMW", { status: "CLOSED" }), network("AIRTEL_OAPI_ZMB", "ZMW", { decimalsInAmount: "NONE" })] },
          { country: "BFA", prefix: "226", displayName: { en: "Burkina Faso" }, providers: [network("ORANGE_BFA", "XOF", { authType: "PREAUTH" })] },
          { country: "SEN", prefix: "221", displayName: { en: "Senegal" }, providers: [network("WAVE_SEN", "XOF", { authType: "REDIRECT_AUTH" })] }
        ]
      }
    };
  }
  if (path === "/predict-provider") return { data: { phoneNumber: call.data!.phoneNumber, provider: "MTN_MOMO_ZMB", country: "ZMB" } };
  if (call.method === "post") {
    const kind = path === "/deposits" ? "depositId" : "refundId";
    const id = call.data![kind];
    if (pawapay.payments.has(id)) return { data: { [kind]: id, status: "DUPLICATE_IGNORED" } };
    const metadata = Object.assign({}, ...(call.data!.metadata || []));
    pawapay.payments.set(id, { ...call.data, amount: call.data!.amount ?? "150.00", currency: call.data!.currency ?? "ZMW", metadata, status: "PROCESSING", created: "2026-12-26T09:00:00Z" });
    return { data: { [kind]: id, status: "ACCEPTED" } };
  }
  const id = path.split("/")[2];
  const found = pawapay.payments.get(id);
  return { data: found ? { status: "FOUND", data: found } : { status: "NOT_FOUND" } };
};
let feeSettings: Record<string, unknown> = {};
mock.module("axios", { exports: { default: { request, get: async () => ({ data: feeSettings }) } } });

const { DonateController } = await import("../DonateController.js");
const { DonationRepo } = await import("../../repositories/DonationRepo.js");
const { FundDonationRepo } = await import("../../repositories/FundDonationRepo.js");
const { DonationBatchRepo } = await import("../../repositories/DonationBatchRepo.js");
const { EventLogRepo } = await import("../../repositories/EventLogRepo.js");
const { GatewayRepo } = await import("../../repositories/GatewayRepo.js");
const { PawaPayGatewayProvider } = await import("../../../../shared/helpers/gateways/PawaPayGatewayProvider.js");
const { GatewayService } = await import("../../../../shared/helpers/GatewayService.js");
const { CaptchaPass } = await import("../../../../shared/helpers/CaptchaPass.js");
PawaPayGatewayProvider.refundPollMs = 1;

type Au = { id?: string; churchId?: string; personId?: string; checkAccess: () => boolean };
const member: Au = { id: "USR1", churchId: "CHU1", personId: "PER1", checkAccess: () => false };
const guest: Au = { checkAccess: () => false };
const staff: Au = { id: "USR9", churchId: "CHU1", personId: "PER9", checkAccess: () => true };
let au: Au = member;
const controller = new DonateController();
const eventLog = new EventLogRepo();
Object.assign(controller, {
  repos: {
    gateway: new GatewayRepo(),
    eventLog,
    donation: new DonationRepo(),
    fundDonation: new FundDonationRepo(),
    donationBatch: new DonationBatchRepo(),
    fund: { load: async (_c: string, id: string) => (["F1", "F2"].includes(id) ? { id, name: "Fund " + id } : null), getOrCreateGeneral: async () => ({ id: "GENERAL" }) }
  },
  actionWrapperAnon: (_req: express.Request, _res: express.Response, action: () => unknown) => action(),
  actionWrapper: (_req: express.Request, _res: express.Response, action: (user: Au) => unknown) => action(au),
  json: (obj: unknown, status: number) => ({ ...(obj as object), httpStatus: status })
});

type Answer = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const res = {} as express.Response;
const call = (method: "startMobilePayment" | "mobilePaymentStatus" | "mobileNetworks" | "charge" | "webhook" | "refund", req: object) =>
  (controller[method] as unknown as (r: object, s: express.Response) => Promise<Answer>).call(controller, { query: {}, headers: {}, ...req }, res);
const newId = () => crypto.randomUUID();
const start = (body: object) => call("startMobilePayment", { body: { churchId: "CHU1", network: "MTN_MOMO_ZMB", phone: "0763 456 789", amount: 150, funds: [{ id: "F1", amount: 100 }, { id: "F2", amount: 50 }], person: { id: "PER1" }, notes: "Thank you", ...body } });
const status = (id: string) => call("mobilePaymentStatus", { params: { churchId: "CHU1", id } });
const charge = (id: string, body: object = {}) => call("charge", { body: { churchId: "CHU1", provider: "pawapay", id, amount: 150, currency: "zmw", funds: [{ id: "F1", amount: 100 }, { id: "F2", amount: 50 }], person: { id: "PER1", email: "donor@example.com", name: "Donor" }, ...body } });
const callback = (body: object) => call("webhook", { params: { provider: "pawapay" }, query: { churchId: "CHU1" }, body, protocol: "https", hostname: "api", get: (): undefined => undefined });
const settle = (id: string, change: object = { status: "COMPLETED" }) => pawapay.payments.set(id, { ...pawapay.payments.get(id), ...change });
const deposits = () => pawapay.calls.filter((c) => c.method === "post" && c.url.endsWith("/deposits"));
const startPaid = async (body: object = {}) => {
  const id = newId();
  assert.equal((await start({ id, ...body })).status, "pending");
  settle(id);
  return id;
};
const assertOneGift = (personId: string | null = "PER1") => {
  assert.equal(rows("donations").length, 1);
  assertObjectContains(rows("donations")[0], { personId, amount: 150, currency: "zmw", status: "complete", method: "Mobile Money", methodDetails: "MTN MOMO ****6789", memo: "Thank you", donationDate: "2026-12-26" });
  assert.deepEqual(rows("fundDonations").map((f) => [f.fundId, f.amount]), [["F1", 100], ["F2", 50]]);
};

beforeEach((t) => {
  for (const table of ["gateways", "eventLogs", "donations", "fundDonations", "donationBatches"]) sqlite.exec(`DELETE FROM ${table}`);
  sqlite.exec("INSERT INTO gateways (id, churchId, provider, privateKey, currency, environment) VALUES ('GAT1', 'CHU1', 'PawaPay', 'token', 'ZMW', 'sandbox')");
  pawapay.calls = [];
  pawapay.payments.clear();
  pawapay.answers.clear();
  pawapay.signedOnly = false;
  feeSettings = {};
  au = member;
  (PawaPayGatewayProvider as unknown as { networkCache: Map<string, unknown> }).networkCache.clear();
  [sendTransactional, notify, creditRegistrationPayment].forEach((f) => f.mock.resetCalls());
  for (const level of ["error", "warn"] as const) (t as unknown as { mock: typeof mock }).mock?.method(console, level, () => {});
});

describe("starting a mobile money payment", () => {
  it("lists only the networks that take the church's currency", async () => {
    const { networks } = await call("mobileNetworks", { params: { churchId: "CHU1" } });
    assert.deepEqual(networks.map((n: Answer) => [n.code, n.prefix, n.decimals, n.available]), [["MTN_MOMO_ZMB", "260", 2, true], ["ZAMTEL_ZMB", "260", 2, false], ["AIRTEL_OAPI_ZMB", "260", 0, true]]);
  });

  it("asks PawaPay for the money the way its docs want it", async () => {
    const id = newId();
    assert.deepEqual(await start({ id, amount: 150.5, funds: [{ id: "F1", amount: 150.5 }] }), { status: "pending" });
    const [deposit] = deposits();
    assert.equal(deposit.url, "https://api.sandbox.pawapay.io/v2/deposits");
    assert.deepEqual(deposit.data, { depositId: id, payer: { type: "MMO", accountDetails: { phoneNumber: "260763456789", provider: "MTN_MOMO_ZMB" } }, amount: "150.5", currency: "ZMW", customerMessage: "St Marks Church Lusaka", metadata: [{ purpose: "gift" }, { churchId: "CHU1" }] });
  });

  it("uses the live address unless the gateway is in test mode", async () => {
    sqlite.exec("UPDATE gateways SET environment = 'production'");
    await start({ id: newId() });
    assert.equal(deposits()[0].url, "https://api.pawapay.io/v2/deposits");
  });

  it("prompts the phone once when the same request arrives twice", async () => {
    const id = newId();
    await Promise.all([start({ id }), start({ id })]);
    assert.equal(deposits().length, 1);
  });

  for (const [name, body, error] of [
    ["a network that is closed", { network: "ZAMTEL_ZMB" }, /not available right now/],
    ["a network of another currency", { network: "ORANGE_BFA" }, /Choose a mobile money network/],
    ["part amounts on a whole-amount network", { network: "AIRTEL_OAPI_ZMB", amount: 10.5, funds: [{ id: "F1", amount: 10.5 }] }, /only accepts whole amounts/],
    ["an amount over the limit", { amount: 60000 }, /from 1 to 50000 ZMW/],
    ["a phone number that is too short", { phone: "123" }, /not valid/]
  ] as const) {
    it(`refuses ${name} without asking PawaPay for money`, async () => {
      const result = await start({ id: newId(), ...body });
      assert.equal(result.status, "failed");
      assert.match(result.error, error);
      assert.equal(deposits().length, 0);
      assert.equal(rows("eventLogs").length, 0);
    });
  }

  for (const [name, body] of [["an unknown fund", { funds: [{ id: "OTHER", amount: 1 }] }], ["funds above the amount", { funds: [{ id: "F1", amount: 500 }] }], ["an id that is not a UUID", { id: "abc" }]] as const) {
    it(`refuses ${name}`, async () => {
      assert.equal((await start({ id: newId(), ...body })).httpStatus, 400);
      assert.equal(deposits().length, 0);
    });
  }

  it("tells the donor why PawaPay refused, and forgets the payment", async () => {
    pawapay.answers.set("/deposits", { status: "REJECTED", failureReason: { failureCode: "INVALID_PHONE_NUMBER" } });
    assertObjectContains(await start({ id: newId() }), { status: "failed", error: "This phone number is not valid for that network." });
    assert.equal(rows("eventLogs").length, 0);
  });

  it("keeps waiting when PawaPay's answer is lost", async () => {
    pawapay.answers.set("/deposits", Object.assign(new Error("timeout"), { isAxiosError: true, code: "ECONNABORTED" }));
    const id = newId();
    assert.deepEqual(await start({ id }), { status: "pending" });
    assertObjectContains(await status(id), { status: "pending" });
  });

  it("needs a guest's captcha pass, and gives a paid guest a fresh one", async () => {
    au = guest;
    assert.equal((await start({ id: newId() })).httpStatus, 403);
    const id = newId();
    await start({ id, captchaPass: CaptchaPass.create("CHU1") });
    assert.equal((await status(id)).pass, undefined);
    settle(id);
    const paid = await status(id);
    assert.equal(paid.status, "complete");
    assert.ok(CaptchaPass.verify({ body: { captchaPass: paid.pass } }, "CHU1"));
  });

  it("treats a login that belongs to no church as a guest", async () => {
    au = { id: "USR5", checkAccess: () => true };
    assert.equal((await start({ id: newId() })).httpStatus, 403);
    assert.equal(deposits().length, 0);
  });

  it("sends the approval code of networks that need one", async () => {
    sqlite.exec("UPDATE gateways SET currency = 'XOF'");
    const gift = { network: "ORANGE_BFA", phone: "07345678", amount: 500, funds: [{ id: "F1", amount: 500 }] };
    assert.match((await start({ id: newId(), ...gift })).error, /Enter the code/);
    await start({ id: newId(), ...gift, code: "123456" });
    assert.equal(deposits()[0].data!.preAuthorisationCode, "123456");
  });

  it("hands over the approval link of networks that redirect", async () => {
    sqlite.exec("UPDATE gateways SET currency = 'XOF'");
    const id = newId();
    await start({ id, network: "WAVE_SEN", phone: "773456789", amount: 500, funds: [{ id: "F1", amount: 500 }], returnUrl: "https://stmarks.b1.church/donate" });
    assertObjectContains(deposits()[0].data, { successfulUrl: "https://stmarks.b1.church/donate", failedUrl: "https://stmarks.b1.church/donate" });
    settle(id, { status: "PROCESSING", authorizationUrl: "https://pay.wave.com/c/1" });
    assert.deepEqual(await status(id), { status: "pending", authorizationUrl: "https://pay.wave.com/c/1" });
  });
});

describe("phone numbers", () => {
  const zambia = { country: "ZMB", prefix: "260" };
  const ivoryCoast = { country: "CIV", prefix: "225" };
  const burkinaFaso = { country: "BFA", prefix: "226" };
  for (const [typed, net, expected] of [
    ["0763456789", zambia, "260763456789"],
    ["763456789", zambia, "260763456789"],
    ["+260 763-456-789", zambia, "260763456789"],
    ["00260763456789", zambia, "260763456789"],
    ["260763456789", zambia, "260763456789"],
    ["0707070707", ivoryCoast, "2250707070707"],
    ["2250707070707", ivoryCoast, "2250707070707"],
    ["07345678", burkinaFaso, "22607345678"],
    ["22607345678", burkinaFaso, "22607345678"]
  ] as const) {
    it(`reads ${typed} as ${expected}`, () => assert.equal(PawaPayGatewayProvider.toMsisdn(typed, net), expected));
  }

  it("falls back to the older form of a Benin number when PawaPay refuses the new one", async () => {
    pawapay.answers.set("/predict-provider", apiError(400, "INVALID_INPUT"));
    const provider = new PawaPayGatewayProvider() as unknown as { checkPhone(config: unknown, msisdn: string): Promise<string | null> };
    assert.equal(await provider.checkPhone({ privateKey: "token", environment: "sandbox" }, "2290151345789"), "22951345789");
  });
});

describe("recording the gift", () => {
  it("records a paid gift once and sends one receipt when the form reports it", async () => {
    const id = await startPaid();
    assert.equal((await charge(id)).status, "succeeded");
    assertOneGift();
    assert.equal((await charge(id)).status, "succeeded");
    assert.equal((await callback({ depositId: id, status: "COMPLETED" })).httpStatus, 200);
    assertOneGift();
    assert.equal(sendTransactional.mock.callCount(), 1);
    assert.equal((await status(id)).used, true);
  });

  it("still sends the receipt when the callback recorded the gift first", async () => {
    const id = await startPaid();
    await callback({ depositId: id, status: "COMPLETED" });
    assertOneGift();
    assert.equal(sendTransactional.mock.callCount(), 0);
    await charge(id);
    assertOneGift();
    assert.equal(sendTransactional.mock.callCount(), 1);
  });

  it("records the donor, funds and note from the start when the donor closes the page", async () => {
    const id = await startPaid();
    await callback({ depositId: id });
    assertOneGift();
  });

  it("records an anonymous gift without a person", async () => {
    const id = await startPaid({ anonymous: true });
    await callback({ depositId: id });
    assertOneGift(null);
  });

  it("a member cannot give in someone else's name", async () => {
    const id = await startPaid({ person: { id: "PER2" } });
    await callback({ depositId: id });
    assertOneGift("PER1");
  });

  for (const [name, change, body, error] of [
    ["a payment that is not finished", { status: "PROCESSING" }, {}, /not completed/],
    ["a declined payment", { status: "FAILED", failureReason: { failureCode: "INSUFFICIENT_BALANCE" } }, {}, /not enough money/],
    ["a payment of another amount", { status: "COMPLETED", amount: "1.00" }, {}, /does not match/],
    ["a payment in another currency", { status: "COMPLETED", currency: "UGX" }, {}, /does not match/]
  ] as const) {
    it(`does not record ${name}`, async () => {
      const id = await startPaid();
      settle(id, change);
      const result = await charge(id, body);
      assert.equal(result.httpStatus, 400);
      assert.match(result.error, error);
      assert.equal(rows("donations").length, 0);
    });
  }

  it("does not accept a payment that was not started here, whatever the request claims", async () => {
    const id = newId();
    pawapay.payments.set(id, { depositId: id, status: "COMPLETED", amount: "150", currency: "ZMW", metadata: {} });
    assert.match((await charge(id, { mobilePayment: { purpose: "gift" } })).error, /not found/);
  });

  it("does not accept a registration's payment as a gift, nor a gift's for a registration", async () => {
    const paidFor = await startPaid({ purpose: "registration", funds: [] });
    assert.match((await charge(paidFor)).error, /something else/);
    const gateway = await GatewayService.getGatewayForChurch("CHU1", {}, new GatewayRepo());
    const repos = (controller as unknown as { repos: Parameters<typeof GatewayService.prepareCharge>[2] }).repos;
    const chargeFor = async (id: string) => {
      const data = { id, amount: 150, currency: "zmw", registration: { id: "REG1", kind: "signup" as const } };
      await GatewayService.prepareCharge(gateway, data, repos);
      return GatewayService.processCharge(gateway, data);
    };
    assert.equal((await chargeFor(await startPaid())).success, false);
    assertObjectContains(await chargeFor(paidFor), { success: true, transactionId: paidFor });
  });
});

describe("callbacks", () => {
  it("believe PawaPay, not the message", async () => {
    const id = newId();
    await start({ id });
    assert.equal((await callback({ depositId: id, status: "COMPLETED", amount: "9999" })).httpStatus, 200);
    assert.equal((await callback({ depositId: newId(), status: "COMPLETED" })).httpStatus, 401);
    assert.equal((await callback({ depositId: "../refunds", status: "COMPLETED" })).httpStatus, 401);
    assert.equal(rows("donations").length, 0);
    settle(id);
    await callback({ depositId: id });
    assertOneGift();
  });

  it("record nothing for a declined payment and send no failed-gift email", async () => {
    const id = newId();
    await start({ id });
    settle(id, { status: "FAILED", failureReason: { failureCode: "PAYMENT_NOT_APPROVED" } });
    assert.equal((await callback({ depositId: id, status: "FAILED" })).httpStatus, 200);
    assert.equal(rows("donations").length, 0);
    assert.equal(notify.mock.callCount(), 0);
    assertObjectContains(await status(id), { status: "failed", error: "The payment was not approved on the phone." });
  });

  it("ignore payments of another church or another system on the same PawaPay account", async () => {
    for (const metadata of [{ purpose: "gift", churchId: "CHU2" }, undefined]) {
      const id = newId();
      pawapay.payments.set(id, { depositId: id, status: "COMPLETED", amount: "150", currency: "ZMW", metadata });
      assert.equal((await callback({ depositId: id })).httpStatus, 200);
    }
    assert.equal(rows("donations").length, 0);
  });

  it("never turn a registration's payment into a gift", async () => {
    const id = await startPaid({ purpose: "registration", funds: [] });
    assert.equal((await callback({ depositId: id })).httpStatus, 200);
    assert.equal(rows("donations").length, 0);
  });

  it("ask for another delivery when PawaPay cannot be asked", async () => {
    const id = await startPaid();
    sqlite.exec("UPDATE gateways SET privateKey = 'expired'");
    assert.equal((await callback({ depositId: id })).httpStatus, 500);
  });
});

describe("refunds", () => {
  const gift = async () => {
    const id = await startPaid();
    await charge(id);
    au = staff;
    return { id, donationId: String(rows("donations")[0].id) };
  };
  const refunds = () => pawapay.calls.filter((c) => c.method === "post" && c.url.endsWith("/refunds"));
  // What becomes of the refund as soon as it is accepted.
  const refundEnds = (change: object) => {
    const set = pawapay.payments.set.bind(pawapay.payments);
    mock.method(pawapay.payments, "set", (id: string, p: Record<string, unknown>) => set(id, p.refundId ? { ...p, ...change } : p), { times: 1 });
  };

  it("marks the gift refunded once PawaPay has sent the money back", async () => {
    const { id, donationId } = await gift();
    refundEnds({ status: "COMPLETED" });
    assertObjectContains(await call("refund", { params: { donationId } }), { success: true });
    assert.deepEqual(refunds()[0].data!.metadata, [{ depositId: id }, { churchId: "CHU1" }]);
    // PawaPay refuses a refund without both, even a full one.
    assertObjectContains(refunds()[0].data, { depositId: id, amount: "150", currency: "ZMW" });
    assert.equal(rows("donations")[0].status, "refunded");
  });

  it("sends staff to the dashboard when part went back earlier", async () => {
    const { donationId } = await gift();
    // The sandbox's own answer; PawaPay's guide names it AMOUNT_TOO_LARGE.
    pawapay.answers.set("/refunds", { status: "REJECTED", failureReason: { failureCode: "INVALID_AMOUNT" } });
    assert.match((await call("refund", { params: { donationId } })).error, /Part of this payment was already refunded/);
    assert.equal(refunds().length, 1);
    assert.equal(rows("donations")[0].status, "complete");
  });

  it("keeps the gift when the refund fails", async () => {
    const { donationId } = await gift();
    refundEnds({ status: "FAILED", failureReason: { failureCode: "RECIPIENT_NOT_FOUND" } });
    assert.match((await call("refund", { params: { donationId } })).error, /no longer exists/);
    assert.equal(rows("donations")[0].status, "complete");
  });

  it("explains a refusal", async () => {
    const { donationId } = await gift();
    pawapay.answers.set("/refunds", { status: "REJECTED", rejectionReason: { rejectionCode: "DEPOSIT_ALREADY_REFUNDED" } });
    assert.match((await call("refund", { params: { donationId } })).error, /already refunded/);
    pawapay.answers.set("/refunds", { status: "REJECTED", failureReason: { failureCode: "INVALID_STATE" } });
    assert.match((await call("refund", { params: { donationId } })).error, /already refunded/);
  });

  it("leaves a slow refund to the callback", async () => {
    const { donationId } = await gift();
    assertObjectContains(await call("refund", { params: { donationId } }), { success: true, pending: true });
    assert.equal(rows("donations")[0].status, "complete");
    const refundId = refunds()[0].data!.refundId;
    settle(refundId);
    await callback({ refundId, status: "COMPLETED" });
    await callback({ refundId, status: "COMPLETED" });
    assert.equal(rows("donations")[0].status, "refunded");
  });

  it("keeps the gift when a slow refund fails, and logs why", async () => {
    const { donationId } = await gift();
    await call("refund", { params: { donationId } });
    const refundId = refunds()[0].data!.refundId;
    settle(refundId, { status: "FAILED", failureReason: { failureCode: "UNSPECIFIED_FAILURE" } });
    assert.equal((await callback({ refundId })).httpStatus, 200);
    assert.equal(rows("donations")[0].status, "complete");
    assertObjectContains(rows("eventLogs").find((e) => e.providerId === `refund:${refundId}`), { status: "failed" });
  });
});

describe("gateway settings and fees", () => {
  const provider = new PawaPayGatewayProvider();
  const config = { gatewayId: "GAT1", churchId: "CHU1", publicKey: "", privateKey: "token", webhookKey: "", currency: "ZMW", environment: "sandbox" };

  it("accepts a working token and explains what is wrong with others", async () => {
    await provider.validateCredentials(config);
    await assert.rejects(provider.validateCredentials({ ...config, privateKey: "bad" }), /sandbox dashboard, not the live one/);
    await assert.rejects(provider.validateCredentials({ ...config, currency: "KES" }), /cannot receive KES/);
    pawapay.signedOnly = true;
    await assert.rejects(provider.validateCredentials(config), /signed requests/);
  });

  it("charges no fee until the church sets one, and rounds it up where parts are not possible", async () => {
    assert.equal(await provider.calculateFees(1000, "CHU1", "ZMW"), 0);
    feeSettings = { transFeeMobile: "3", flatRateMobile: "0" };
    assert.equal(await provider.calculateFees(1000, "CHU1", "ZMW"), 30.93);
    assert.equal(await provider.calculateFees(1000, "CHU1", "XOF"), 31);
  });
});
