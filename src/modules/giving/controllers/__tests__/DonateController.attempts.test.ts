import "reflect-metadata";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, beforeEach, describe, it, mock } from "node:test";
import type express from "express";
import type { Kysely } from "kysely";
import type { ChargeResult, SubscriptionResult } from "../../../../shared/helpers/gateways/IGatewayProvider.js";
import type { ChargeRequest, SubscribeRequest } from "../types.js";

// Donors pressing Give twice, lost answers, and saves that fail after the money moved, on a real church file.
const home = mkdtempSync(join(tmpdir(), "gift-attempts-"));
const root = resolve(import.meta.dirname, "../../../../..");
mkdirSync(join(home, "churches"));
Object.assign(process.env, { ENVIRONMENT: "selfhost", SELF_HOSTED: "1", STORE_DIR: join(home, "churches"), STORE_LAYOUT: join(root, "tools/shared-trial/tenants-v1.json"), FILE_STORE: "disk", JWT_SECRET: "x".repeat(32), ENCRYPTION_KEY: "x".repeat(32) });

const { execute } = createRequire(import.meta.url)(join(root, "deploy/church-store/store.cjs"));
const { upgrade } = await import(join(root, "tools/shared-trial/schema.mjs"));
const { directory } = await import(join(root, "deploy/demo-directory/service.mjs"));
const { installLocalDirectory } = await import("../../../../shared/infrastructure/localSQLite.js");
const { registerLocalWorker, demoStore } = await import("../../../../shared/infrastructure/demo/ChurchStore.js");
const { KyselyPool } = await import("../../../../shared/infrastructure/KyselyPool.js");
const { WebhookDispatcher } = await import("../../../../shared/webhooks/index.js");
const { StripeHelper } = await import("../../../../shared/helpers/StripeHelper.js");
const { GatewayService } = await import("../../../../shared/helpers/GatewayService.js");
const { Repos } = await import("../../repositories/index.js");
const { MissingGiftHelper } = await import("../../helpers/MissingGiftHelper.js");
const { DonationRateLimiter } = await import("../../helpers/DonationRateLimiter.js");
const { DonateController } = await import("../DonateController.js");

type Row = Record<string, unknown>;
type Answer = { id?: string; status?: string | number; obj?: { error?: string; uncertain?: boolean } };
const KEY = "0123456789abcdef0123";
const P = "PERSON00001";
let church = "";
let provider = "";
let failInsert: RegExp | null = null;
let failures = 0;
const receipts = mock.fn();
const db = () => KyselyPool.getDb<Record<string, Row>>("giving") as Kysely<Record<string, Row>>;
const inChurch = <T>(fn: () => Promise<T>) => demoStore().runOwned(church, fn) as Promise<T>;

const realCharge = GatewayService.processCharge.bind(GatewayService);
const charge = mock.method(GatewayService, "processCharge", async (): Promise<ChargeResult> => ({ success: true, transactionId: "pi_1", data: { id: "pi_1", status: "succeeded" } }));
const realCreateSubscription = GatewayService.createSubscription.bind(GatewayService);
const createSubscription = mock.method(GatewayService, "createSubscription", async (): Promise<SubscriptionResult> => ({ success: true, subscriptionId: "sub_1", data: { id: "sub_1", status: "active" } }));
const cancelSubscription = mock.method(GatewayService, "cancelSubscription", async () => undefined);

function controller() {
  const result = new DonateController();
  Object.assign(result, {
    repos: new Repos(),
    actionWrapper: (_q: unknown, _s: unknown, action: (au: unknown) => unknown) => action({ id: "USER0000001", personId: P, churchId: church, checkAccess: () => false }),
    json: (obj: unknown, status: number) => ({ obj, status }),
    getGateway: async () => ({ id: "GAT1", churchId: church, provider, currency: "usd", privateKey: "", publicKey: "", webhookKey: "" }),
    savedMethodAllowed: async () => true,
    receiptContext: async () => ({ church: {}, funds: [] }),
    sendEmails: receipts
  });
  return result;
}

const body = (extra: Row = {}) => ({ provider, id: "pm_1", type: "card", amount: 25, customerId: "cus_1", funds: [{ id: "FUNDa", amount: 25 }], person: { id: P, email: "d@example.com", name: "Donor" }, idempotencyKey: KEY, ...extra });
const give = async (extra: Row = {}) => (await controller().charge({ body: body(extra) } as unknown as express.Request<{}, {}, ChargeRequest>, {} as express.Response)) as Answer;
const subscribe = async (extra: Row = {}) => (await controller().subscribe({ body: body({ interval: { interval: "month", interval_count: 1 }, ...extra }) } as unknown as express.Request<{}, {}, SubscribeRequest>, {} as express.Response)) as Answer;
const attempts = () => db().selectFrom("eventLogs").selectAll().where("provider", "=", "donate").execute();
const stripeError = (type: string, message: string) => Object.assign(new Error(message), { type });

before(() => {
  const file = join(home, "shared.sqlite");
  const shared = new DatabaseSync(file);
  const layout = upgrade(shared);
  shared.close();
  const service = directory(file);
  installLocalDirectory((input: unknown) => service.execute(input));
  registerLocalWorker(async (input) => {
    if (failures > 0 && failInsert?.test(String(input.sql || ""))) { failures--; return { ok: false, church: input.church, code: "SQLITE_ERROR" }; }
    try {
      return await execute(input);
    } catch (e) {
      return { ok: false, church: input.church, code: [1555, 2067].includes((e as { errcode?: number }).errcode) ? "ER_DUP_ENTRY" : "SQLITE_ERROR" };
    }
  }, { sqliteDirectory: true, layout });
  mock.method(WebhookDispatcher, "emit", async () => undefined);
});

after(() => {
  rmSync(home, { recursive: true, force: true });
  // The store keeps its maintenance timers and connections open.
  setImmediate(() => process.exit());
});

beforeEach(async () => {
  failures = 0;
  provider = "kingdomfunding";
  for (const fn of [charge, createSubscription, cancelSubscription, receipts]) fn.mock.resetCalls();
  church = randomUUID().replaceAll("-", "").slice(0, 11);
  await demoStore().provision(church);
  await inChurch(() => db().insertInto("funds").values({ id: "FUNDa", churchId: church, name: "General Fund", taxDeductible: 1, visible: 1, removed: 0 }).execute());
});

describe("one press of Give", () => {
  it("is charged and receipted once when it is sent again", () => inChurch(async () => {
    const first = await give();
    const second = await give();
    assert.equal(charge.mock.callCount(), 1);
    assert.equal(receipts.mock.callCount(), 1);
    assert.equal(first.id, "pi_1");
    assert.deepEqual({ id: second.id, status: second.status }, { id: "pi_1", status: "succeeded" });
  }));

  it("is charged once when both requests arrive together", () => inChurch(async () => {
    const answers = await Promise.all([give(), give()]);
    assert.equal(charge.mock.callCount(), 1);
    assert.ok(answers.every((a) => a.id === "pi_1" || a.obj?.uncertain));
  }));

  it("is not sent again when the gateway never answered", () => inChurch(async () => {
    charge.mock.mockImplementationOnce(async () => ({ success: false, transactionId: "", data: { error: "timeout" }, outcomeUnknown: true }));
    const first = await give();
    assert.equal(first.status, 409);
    assert.equal(first.obj.uncertain, true);
    assert.equal((await give()).obj.uncertain, true);
    assert.equal(charge.mock.callCount(), 1);
  }));

  it("can be tried again after a decline", () => inChurch(async () => {
    charge.mock.mockImplementationOnce(async () => ({ success: false, transactionId: "", data: { error: "Card declined" } }));
    const declined = await give();
    assert.equal(declined.status, 400);
    assert.deepEqual(declined.obj, { error: "Card declined" });
    assert.equal((await give()).id, "pi_1");
  }));

  it("two presses, or a form that sends no key, are separate gifts", () => inChurch(async () => {
    await give();
    await give({ idempotencyKey: "another-key-0123456789" });
    await give({ idempotencyKey: undefined });
    await give({ idempotencyKey: { $ne: 1 } });
    assert.equal(charge.mock.callCount(), 4);
    assert.equal((await attempts()).length, 2);
  }));

  it("does not stand in the way of a payment already made in Paystack's window", () => inChurch(async () => {
    provider = "paystack";
    await give({ id: "ref_1" });
    await give({ id: "ref_2" });
    assert.equal(charge.mock.callCount(), 2);
  }));

  it("reaches Stripe with the same key each time", () => inChurch(async () => {
    provider = "stripe";
    const donate = mock.method(StripeHelper, "donate", async () => { throw stripeError("StripeConnectionError", "socket hang up"); });
    charge.mock.mockImplementation(realCharge as never);
    try {
      assert.equal((await give()).obj.uncertain, true);
      donate.mock.mockImplementationOnce(async () => ({ id: "pi_1", status: "succeeded" }) as never);
      assert.equal((await give()).id, "pi_1");
      const keys = donate.mock.calls.map((c) => (c.arguments as unknown[])[2]);
      assert.deepEqual(keys, [`donate-${church}-${KEY}`, `donate-${church}-${KEY}`]);
      // A key that is not one of ours never reaches the gateway.
      donate.mock.mockImplementationOnce(async () => ({ id: "pi_2", status: "succeeded" }) as never);
      await give({ idempotencyKey: "short" });
      assert.equal((donate.mock.calls.at(-1).arguments as unknown[])[2], undefined);
      donate.mock.mockImplementationOnce(async () => { throw stripeError("StripeCardError", "Your card was declined."); });
      assert.deepEqual((await give({ idempotencyKey: "another-key-0123456789" })).obj, { error: "Your card was declined." });
    } finally {
      donate.mock.restore();
      charge.mock.mockImplementation(async () => ({ success: true, transactionId: "pi_1", data: { id: "pi_1", status: "succeeded" } }));
    }
  }));
});

describe("a gift from a bank account Stripe has not verified", () => {
  it("is refused without a receipt, a missing-gift watch or a counted decline", () => inChurch(async () => {
    provider = "stripe";
    const donate = mock.method(StripeHelper, "donate", async () => ({ id: "pi_1", status: "requires_action", client_secret: "s" }) as never);
    const cancel = mock.method(StripeHelper, "cancelPaymentIntent", async () => ({ id: "pi_1", status: "canceled" }) as never);
    const expect = mock.method(MissingGiftHelper, "expect", async () => undefined);
    const decline = mock.method(DonationRateLimiter, "recordDecline", async () => undefined);
    charge.mock.mockImplementation(realCharge as never);
    try {
      const answer = await give({ type: "bank" });
      assert.equal(receipts.mock.callCount(), 0);
      assert.equal(answer.status, 400);
      assert.match(answer.obj.error, /bank account has not been verified/);
      assert.equal(cancel.mock.callCount(), 1);
      assert.equal(expect.mock.callCount(), 0);
      assert.equal(decline.mock.callCount(), 0);
      assert.equal((await attempts()).length, 0);
    } finally {
      for (const m of [donate, cancel, expect, decline]) m.mock.restore();
      charge.mock.mockImplementation(async () => ({ success: true, transactionId: "pi_1", data: { id: "pi_1", status: "succeeded" } }));
    }
  }));
});

describe("a recurring gift from a bank account Stripe could not charge", () => {
  const start = (voidInvoice: () => Promise<never>) => inChurch(async () => {
    provider = "stripe";
    const mocks = [
      mock.method(StripeHelper, "createSubscription", async () => ({ id: "sub_1", status: "incomplete", latest_invoice: "in_1" }) as never),
      mock.method(StripeHelper, "deleteSubscription", async () => ({ id: "sub_1", status: "canceled" }) as never),
      mock.method(StripeHelper, "voidInvoice", voidInvoice),
      mock.method(DonationRateLimiter, "recordDecline", async () => undefined)
    ];
    createSubscription.mock.mockImplementation(realCreateSubscription as never);
    try {
      const answer = await subscribe({ type: "bank" });
      const rows = await db().selectFrom("subscriptions").selectAll().execute();
      return { answer, rows: rows.length, kept: (await attempts()).length, declines: mocks[3].mock.callCount() };
    } finally {
      for (const m of mocks) m.mock.restore();
      createSubscription.mock.mockImplementation(async () => ({ success: true, subscriptionId: "sub_1", data: { id: "sub_1", status: "active" } }));
    }
  });

  it("is refused without being saved, receipted or counted as a decline", async () => {
    const { answer, rows, kept, declines } = await start(async () => ({ id: "in_1", status: "void" }) as never);
    assert.equal(receipts.mock.callCount(), 0);
    assert.equal(answer.status, 400);
    assert.match(answer.obj.error, /could not be started from this bank account/);
    assert.deepEqual([rows, kept, declines], [0, 0, 0]);
  });

  it("is not called canceled when Stripe could still collect it", async () => {
    const { answer, rows } = await start(async () => { throw new Error("gateway down"); });
    assert.equal(receipts.mock.callCount(), 0);
    assert.equal(answer.status, 409);
    assert.equal(answer.obj.uncertain, true);
    assert.equal(rows, 0);
  });
});

describe("a new recurring gift", () => {
  const saved = async () => [(await db().selectFrom("subscriptions").selectAll().execute()).length, (await db().selectFrom("subscriptionFunds").selectAll().execute()).length];

  it("is created once when it is sent again", () => inChurch(async () => {
    await subscribe();
    const second = await subscribe();
    assert.equal(createSubscription.mock.callCount(), 1);
    assert.equal(receipts.mock.callCount(), 1);
    assert.equal(second.status, "active");
    assert.deepEqual(await saved(), [1, 1]);
  }));

  it("is saved on a second try, leaving no half-saved copy", () => inChurch(async () => {
    [failInsert, failures] = [/insert into.{1,3}subscriptionFunds/i, 1];
    assert.equal((await subscribe()).status, "active");
    assert.equal(cancelSubscription.mock.callCount(), 0);
    assert.deepEqual(await saved(), [1, 1]);
  }));

  it("is canceled at the gateway when it cannot be saved", () => inChurch(async () => {
    [failInsert, failures] = [/insert into.{1,3}subscriptions/i, 2];
    const answer = await subscribe();
    assert.equal(answer.status, 409);
    assert.match(answer.obj.error, /was canceled/);
    assert.deepEqual((cancelSubscription.mock.calls[0].arguments as unknown[])[1], "sub_1");
    assert.deepEqual(await saved(), [0, 0]);
    assert.equal(receipts.mock.callCount(), 0);
  }));

  it("never claims to be canceled when the cancel failed too", () => inChurch(async () => {
    [failInsert, failures] = [/insert into.{1,3}subscriptions/i, 2];
    cancelSubscription.mock.mockImplementationOnce(async () => { throw new Error("gateway down"); });
    const answer = await subscribe();
    assert.equal(answer.obj.uncertain, true);
    assert.doesNotMatch(answer.obj.error, /canceled/);
  }));

  it("never cancels a recurring gift that belongs to someone else", () => inChurch(async () => {
    await db().insertInto("subscriptions").values({ id: "sub_1", churchId: church, personId: "PERSON00002", customerId: "cus_2" }).execute();
    assert.equal((await subscribe()).status, 500);
    assert.equal(cancelSubscription.mock.callCount(), 0);
  }));
});
