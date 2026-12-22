import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type express from "express";
import { sqliteDb } from "../../../../__tests__/sqliteDb.js";
import { assertObjectContains } from "../../../../__tests__/assertHelpers.js";

// The real webhook route, Stripe provider and repos over SQLite; only Stripe itself and the other modules are stand-ins.
const store = sqliteDb(`
  CREATE TABLE gateways (id TEXT PRIMARY KEY, churchId TEXT, provider TEXT, publicKey TEXT, privateKey TEXT, webhookKey TEXT, productId TEXT, payFees INTEGER, currency TEXT, settings TEXT, environment TEXT, createdAt TEXT, updatedAt TEXT);
  CREATE TABLE eventLogs (id TEXT PRIMARY KEY, churchId TEXT, customerId TEXT, provider TEXT, providerId TEXT, status TEXT, eventType TEXT, message TEXT, created TEXT, resolved INTEGER, UNIQUE (churchId, providerId));
  CREATE TABLE donations (id TEXT PRIMARY KEY, churchId TEXT, batchId TEXT, personId TEXT, donationDate TEXT, amount REAL, currency TEXT, method TEXT, methodDetails TEXT, notes TEXT, memo TEXT, entryTime TEXT, enteredBy TEXT, status TEXT, transactionId TEXT);
  CREATE TABLE fundDonations (id TEXT PRIMARY KEY, churchId TEXT, donationId TEXT, fundId TEXT, amount REAL);
  CREATE TABLE donationBatches (id TEXT PRIMARY KEY, churchId TEXT, name TEXT, batchDate TEXT, status TEXT, closedDate TEXT, closedBy TEXT);
`);
const { state, rows, sqlite } = store;
let nextId = 0;
mock.module("../../db/index.js", { exports: { getDb: () => store.db } });
mock.module("@churchapps/apihelper", {
  exports: {
    UniqueIdHelper: { shortId: () => "id" + ++nextId },
    EncryptionHelper: { decrypt: (v: string) => v },
    DateHelper: { toMysqlDate: (d: Date) => d?.toISOString().slice(0, 19).replace("T", " ") },
    ArrayHelper: {},
    CurrencyHelper: {}
  }
});
const emit = mock.fn(async (..._args: unknown[]) => {});
mock.module("../../../../shared/webhooks/index.js", { exports: { WebhookDispatcher: { emit } } });
mock.module("../../../../shared/events/InternalEventBus.js", { exports: { DONATION_READY: "donation.ready", InternalEventBus: { publish: mock.fn(async () => {}) } } });
const creditRegistrationPayment = mock.fn(async (..._args: unknown[]): Promise<string> => "credited");
const knownRegistrationPayments = new Set<string>();
mock.module("../../../../shared/modules/index.js", {
  exports: {
    getMembershipModuleGateway: () => ({ loadChurch: async () => ({ timeZone: "America/Chicago" }), loadCampusTimeZone: async (): Promise<null> => null }),
    getContentModuleGateway: () => ({ creditRegistrationPayment, hasRegistrationPayment: async (_c: string, ids: string[]) => ids.some((id) => knownRegistrationPayments.has(id)) })
  }
});
mock.module("../GivingBaseController.js", { exports: { GivingBaseController: class {} } });
mock.module("../../../../shared/helpers/Environment.js", { exports: { Environment: {} } });
mock.module("../../../../shared/helpers/Permissions.js", { exports: { Permissions: {} } });
mock.module("../../../../shared/helpers/TransactionalEmailHelper.js", { exports: { TransactionalEmailHelper: {} } });
const notify = mock.fn(async (..._args: unknown[]) => true);
mock.module("../../helpers/DunningHelper.js", { exports: { DunningHelper: { notify, notifyCanceled: mock.fn(async () => true) } } });
mock.module("stripe", { exports: { default: class Stripe {} } });
mock.module("axios", { exports: { default: {} } });

const { StripeHelper } = await import("../../../../shared/helpers/StripeHelper.js");
let delivered: unknown;
mock.method(StripeHelper, "verifySignature", async () => delivered as never);
mock.method(StripeHelper, "getPaymentDetails", async () => ({ method: "Card", methodDetails: "4242" }));
const { DonateController } = await import("../DonateController.js");
const { DonationRepo } = await import("../../repositories/DonationRepo.js");
const { FundDonationRepo } = await import("../../repositories/FundDonationRepo.js");
const { DonationBatchRepo } = await import("../../repositories/DonationBatchRepo.js");
const { EventLogRepo } = await import("../../repositories/EventLogRepo.js");
const { GatewayRepo } = await import("../../repositories/GatewayRepo.js");

const loadForSubscriptionLog = mock.fn(async (_c: string, id: string) => (id === "sub_1" ? [{ id: "SF1", subscriptionId: "sub_1", fundId: "MISSIONS", amount: 40 }] : []));
const controller = new DonateController();
Object.assign(controller, {
  repos: {
    gateway: new GatewayRepo(),
    eventLog: new EventLogRepo(),
    donation: new DonationRepo(),
    fundDonation: new FundDonationRepo(),
    donationBatch: new DonationBatchRepo(),
    customer: { load: async () => ({ personId: "PER1" }) },
    fund: { getOrCreateGeneral: async () => ({ id: "GENERAL" }) },
    subscriptionFunds: { loadForSubscriptionLog }
  },
  actionWrapperAnon: (_req: express.Request, _res: express.Response, action: () => unknown) => action(),
  json: (obj: unknown, status: number) => ({ obj, status })
});

const deliver = async (event: { id: string; type: string; object: Record<string, unknown> }) => {
  delivered = { id: event.id, type: event.type, data: { object: event.object } };
  const req = { params: { provider: "stripe" }, query: { churchId: "CHU1" }, headers: { "stripe-signature": "sig" }, body: { id: event.id, type: event.type }, protocol: "https", hostname: "api", get: (): undefined => undefined };
  return ((await controller.webhook(req as unknown as express.Request<{ provider: string }>, {} as express.Response)) as { status: number }).status;
};
const seconds = (iso: string) => new Date(iso).getTime() / 1000;
const gift = (metadata: Record<string, string> = { funds: JSON.stringify([{ id: "F1", amount: 30 }, { id: "F2", amount: 20 }]) }, extra: Record<string, unknown> = {}) => ({
  id: "evt_1",
  type: "payment_intent.succeeded",
  object: { id: "pi_1", object: "payment_intent", amount: 5000, amount_received: 5000, currency: "usd", customer: "cus_1", status: "succeeded", created: seconds("2027-01-01T02:00:00Z"), metadata, ...extra }
});
const createdEmits = () => emit.mock.calls.filter((c) => c.arguments[1] === "donation.created").length;
const assertOneFullGift = () => {
  assert.equal(rows("donations").length, 1);
  assert.deepEqual(rows("fundDonations").map((f) => [f.donationId, f.fundId, f.amount]), [[rows("donations")[0].id, "F1", 30], [rows("donations")[0].id, "F2", 20]]);
  assert.equal(createdEmits(), 1);
  assert.equal(rows("eventLogs").length, 1);
};

beforeEach(() => {
  for (const t of ["gateways", "eventLogs", "donations", "fundDonations", "donationBatches"]) sqlite.exec(`DELETE FROM ${t}`);
  sqlite.exec("INSERT INTO gateways (id, churchId, provider, privateKey, webhookKey, currency) VALUES ('GAT1', 'CHU1', 'Stripe', 'sk', 'whsec', 'usd')");
  state.fail = null;
  knownRegistrationPayments.clear();
  [emit, notify, creditRegistrationPayment, loadForSubscriptionLog].forEach((f) => f.mock.resetCalls());
  creditRegistrationPayment.mock.mockImplementation(async () => "credited");
});

describe("webhook delivered again after a failure", () => {
  for (const [name, pattern] of [["the gift", /insert into "donations"/], ["its fund rows", /insert into "fundDonations"/], ["the event log", /insert into "eventLogs"/]] as const) {
    it(`records the gift once when saving ${name} failed the first time`, async (t) => {
      t.mock.method(console, "error", () => {});
      state.fail = (text) => pattern.test(text);
      assert.equal(await deliver(gift()), 500);
      assert.equal(rows("eventLogs").length, 0);
      state.fail = null;
      assert.equal(await deliver(gift()), 200);
      assertOneFullGift();
      assert.equal(await deliver(gift()), 200);
      assertOneFullGift();
    });
  }

  it("records one gift when the same event is delivered several times at once", async () => {
    const statuses = await Promise.all([deliver(gift()), deliver(gift()), deliver(gift())]);
    assert.deepEqual(statuses, [200, 200, 200]);
    assertOneFullGift();
  });

  it("does not turn a refunded gift back into a paid one", async () => {
    await deliver(gift());
    sqlite.exec("UPDATE donations SET status = 'refunded'; DELETE FROM eventLogs");
    assert.equal(await deliver(gift()), 200);
    assert.equal(rows("donations")[0].status, "refunded");
  });
});

describe("gift dates", () => {
  it("dates a gift made at 8pm Central on December 31 in the old year, and the new batch with it", async () => {
    await deliver(gift());
    assert.equal(rows("donations")[0].donationDate, "2026-12-31");
    assert.equal(rows("donationBatches")[0].batchDate, "2026-12-31");
  });
});

describe("recurring gifts on Stripe API version 2025-03-31 and later", () => {
  const intent = (type: string) => ({ id: "evt_" + type, type, object: { id: "pi_sub", object: "payment_intent", amount: 4000, amount_received: 4000, currency: "usd", customer: "cus_1", created: seconds("2026-12-20T15:00:00Z"), description: "Subscription update", metadata: {} } });
  const invoice = { id: "evt_invoice", type: "invoice.paid", object: { id: "in_1", object: "invoice", amount_paid: 4000, currency: "usd", customer: "cus_1", created: seconds("2026-12-20T15:00:00Z"), billing_reason: "subscription_cycle", status: "paid", parent: { type: "subscription_details", subscription_details: { subscription: "sub_1" } } } };

  it("records one gift in the subscription's fund from a bank payment's three events", async () => {
    for (const event of [intent("payment_intent.processing"), intent("payment_intent.succeeded"), invoice]) assert.equal(await deliver(event), 200);
    assert.deepEqual(rows("donations").map((d) => [d.transactionId, d.amount, d.status]), [["in_1", 40, "complete"]]);
    assert.deepEqual(rows("fundDonations").map((f) => [f.fundId, f.amount]), [["MISSIONS", 40]]);
  });

  it("reads the subscription from the invoice lines when the parent does not name it", async () => {
    await deliver({ ...invoice, object: { ...invoice.object, parent: null, lines: { data: [{ parent: { subscription_item_details: { subscription: "sub_1" } } }] } } });
    assert.deepEqual(rows("fundDonations").map((f) => f.fundId), ["MISSIONS"]);
  });
});

describe("registration payments", () => {
  const tagged = (extra: Record<string, unknown> = {}) => gift({ funds: "[]", registrationId: "REG1", registrationKind: "signup" }, extra);

  it("credits the registration and records no gift", async () => {
    assert.equal(await deliver(tagged()), 200);
    assertObjectContains(creditRegistrationPayment.mock.calls[0].arguments[1], { registrationId: "REG1", kind: "signup", transactionId: "pi_1", amount: 50, currency: "usd", provider: "Stripe" });
    assert.equal(rows("donations").length, 0);
    assert.equal(rows("eventLogs").length, 1);
  });

  it("reads a yen amount in whole units", async () => {
    await deliver(tagged({ amount: 5000, amount_received: 5000, currency: "jpy" }));
    assertObjectContains(creditRegistrationPayment.mock.calls[0].arguments[1], { amount: 5000, currency: "jpy" });
  });

  it("asks for another delivery while checkout is still recording the payment", async (t) => {
    t.mock.method(console, "error", () => {});
    creditRegistrationPayment.mock.mockImplementation(async () => "busy");
    assert.equal(await deliver(tagged()), 500);
    assert.equal(rows("eventLogs").length, 0);
  });

  it("waits for a bank payment to settle", async () => {
    await deliver({ ...tagged(), type: "payment_intent.processing" });
    assert.equal(creditRegistrationPayment.mock.callCount(), 0);
    assert.equal(rows("donations").length, 0);
  });

  it("never records a gift for a charge without a tag that already paid for a registration", async () => {
    knownRegistrationPayments.add("pi_1");
    await deliver(gift({}));
    assert.equal(rows("donations").length, 0);
  });
});
