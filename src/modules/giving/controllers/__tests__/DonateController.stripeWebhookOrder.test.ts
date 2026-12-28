import "reflect-metadata";
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import type express from "express";
import type { GatewayConfig } from "../../../../shared/helpers/gateways/IGatewayProvider.js";
import type { Donation, FundDonation } from "../../models/index.js";
import type { DonateController as DonateControllerType } from "../DonateController.js";

const creditRegistrationPayment = mock.fn(async (_churchId: string, _charge: { registrationId: string; transactionId: string; amount: number }) => "credited");
mock.module("../../../../shared/modules/index.js", { exports: { getContentModuleGateway: () => ({ hasRegistrationPayment: async () => false, creditRegistrationPayment }), getMembershipModuleGateway: () => ({ loadChurch: async (): Promise<null> => null, loadCampusTimeZone: async (): Promise<null> => null }) } });
mock.module("../GivingBaseController.js", { exports: { GivingBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../../../shared/helpers/Permissions.js", { exports: { Permissions: { donations: { edit: "donationsEdit" } } } });
mock.module("../../../../shared/helpers/Environment.js", { exports: { Environment: { membershipApi: "http://membership" } } });
mock.module("../../../../shared/helpers/TransactionalEmailHelper.js", { exports: { TransactionalEmailHelper: {} } });
mock.module("../../helpers/DunningHelper.js", { exports: { DunningHelper: { notify: mock.fn() } } });
mock.module("../../models/index.js", { exports: {} });
// UniqueIdHelper: EventLogRepo (loaded through DonateController) imports it; Jest's factory mock gave it undefined too.
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: undefined, CurrencyHelper: {} } });
mock.module("axios", { exports: { default: { get: mock.fn(), post: mock.fn() } } });
// Jest auto-mocked "stripe" globally; nothing here constructs a client, so an empty class stands in.
mock.module("stripe", { exports: { default: class Stripe {} } });
const verifyWebhookOnce: (() => Promise<unknown>)[] = [];
const verifySignatureOnce: (() => Promise<unknown>)[] = [];
// jest.requireActual: the real helpers, loaded after the mocks above.
const { StripeHelper } = await import("../../../../shared/helpers/StripeHelper.js");
const { StripeGatewayProvider } = await import("../../../../shared/helpers/gateways/StripeGatewayProvider.js");
const GatewayService = {
  getProviderFromGateway: mock.fn(() => ({ capabilities: { supportsWebhooks: true } })),
  // jest's mockImplementationOnce queue: node's mockImplementationOnce targets the next call number, so two deliveries
  // queued before either call would overwrite each other. Each delivery pushes its handler; calls take them in order.
  getRegistrationPayment: (_gateway: unknown, eventData: unknown) => new StripeGatewayProvider().getRegistrationPayment(eventData as never),
  verifyWebhook: mock.fn(async () => verifyWebhookOnce.shift()?.()),
  classifyWebhookEvent: (_gateway: unknown, eventType: string) => new StripeGatewayProvider().classifyWebhookEvent(eventType),
  supportsReplayEvents: () => true,
  listReplayEvents: (_gateway: unknown, start: number, end: number) => new StripeGatewayProvider().listReplayEvents({ privateKey: "sk_test" } as GatewayConfig, start, end),
  importReplayEvent: (_gateway: unknown, churchId: string, event: unknown, repos: unknown) => new StripeGatewayProvider().importReplayEvent({ privateKey: "sk_test" } as GatewayConfig, churchId, event as never, repos as never),
  logEvent: mock.fn(),
  logDonation: (_gateway: unknown, churchId: string, eventData: unknown, repos: unknown, status: "pending" | "complete" | "failed") => StripeHelper.logDonation("sk_test", churchId, eventData as never, repos as never, status),
  updateDonationStatus: (_gateway: unknown, churchId: string, transactionId: string, status: "pending" | "complete" | "failed" | "refunded", repos: unknown) => StripeHelper.updateDonationStatus(churchId, transactionId, status, repos as never)
};
mock.module("../../../../shared/helpers/GatewayService.js", { exports: { GatewayService } });

const { DonateController } = await import("../DonateController.js");

// jest.spyOn(StripeHelper, ...): verifySignature calls through until a test queues a one-off result; getPaymentDetails is set in beforeEach.
const signatureHelper = StripeHelper as unknown as { verifySignature: (...args: unknown[]) => Promise<unknown> };
const realVerifySignature = signatureHelper.verifySignature;
mock.method(signatureHelper, "verifySignature", (...args: unknown[]) => verifySignatureOnce.shift()?.() ?? realVerifySignature.apply(signatureHelper, args));
const getPaymentDetails = mock.method(StripeHelper as unknown as { getPaymentDetails: (...args: unknown[]) => Promise<unknown> }, "getPaymentDetails");

// One one-time card gift: Stripe sends charge.succeeded and payment_intent.succeeded for it.
const charge = { id: "ch_1", object: "charge", payment_intent: "pi_1", amount: 12301, currency: "usd", customer: "cus_1", created: 1762600000, metadata: {} };
const paymentIntent = { id: "pi_1", object: "payment_intent", latest_charge: "ch_1", amount: 12301, amount_received: 12301, currency: "usd", customer: "cus_1", created: 1762600000, metadata: {} };
const registration = { funds: "[]", registrationId: "REG1", registrationKind: "signup" };
const events: Record<string, { eventId: string; eventType: string; eventData: Record<string, unknown> }> = {
  charge: { eventId: "evt_charge", eventType: "charge.succeeded", eventData: charge },
  paymentIntent: { eventId: "evt_pi", eventType: "payment_intent.succeeded", eventData: paymentIntent },
  // A source-based charge from before PaymentIntents: charge.succeeded is its only event.
  legacy: { eventId: "evt_legacy", eventType: "charge.succeeded", eventData: { ...charge, id: "ch_2", payment_intent: null } },
  funded: { eventId: "evt_funded", eventType: "charge.succeeded", eventData: { ...charge, metadata: { funds: JSON.stringify([{ id: "FUN2", amount: 100 }, { id: "FUN3", amount: 23.01 }]), memo: "Roof" } } },
  recurring: { eventId: "evt_recurring", eventType: "charge.succeeded", eventData: { ...charge, invoice: "in_1", description: "Subscription update" } },
  hold: { eventId: "evt_hold", eventType: "charge.succeeded", eventData: { ...charge, captured: false } },
  bankPending: { eventId: "evt_processing", eventType: "payment_intent.processing", eventData: { ...paymentIntent, status: "processing" } },
  registrationCharge: { eventId: "evt_reg_charge", eventType: "charge.succeeded", eventData: { ...charge, metadata: registration } },
  registrationIntent: { eventId: "evt_reg_pi", eventType: "payment_intent.succeeded", eventData: { ...paymentIntent, metadata: registration } }
};

function makeController() {
  const rows: Donation[] = [];
  const funds: FundDonation[][] = [];
  const controller = new DonateController();
  const repos = {
    gateway: { loadAll: mock.fn(async () => [{ id: "GAT1", provider: "Stripe" }]) },
    eventLog: { loadByProviderId: mock.fn(async (): Promise<null> => null), save: mock.fn(async () => {}) },
    customer: { load: mock.fn(async () => ({ personId: "PER1" })) },
    donationBatch: { getOrCreateCurrent: mock.fn(async () => ({ id: "BAT1" })) },
    fundDonation: { loadByDonationId: mock.fn(async (): Promise<{ id: string }[]> => [{ id: "FD1" }]) },
    fund: { getOrCreateGeneral: mock.fn(async () => ({ id: "FUN1" })) },
    donation: {
      loadByTransactionId: mock.fn(async (_c: string, id: string) => rows.find((r) => r.transactionId === id) || null),
      loadRecordedTransactionIds: mock.fn(async (_c: string, ids: string[]) => new Set(rows.map((r) => r.transactionId).filter((id) => ids.includes(id!)))),
      loadByAmountAndDates: mock.fn(async (): Promise<Donation[]> => []),
      // Like DonationRepo.saveOnce: one row per transaction id, and a call that finds the row still adds its funds.
      saveOnce: mock.fn(async (d: Donation, f: FundDonation[]) => {
        if (!rows.some((r) => r.transactionId === d.transactionId)) rows.push(d);
        funds.push(f);
      }),
      updateStatus: mock.fn(async (_c: string, id: string, status: Donation["status"]) => { rows.filter((r) => r.transactionId === id).forEach((r) => { r.status = status; }); })
    }
  };
  Object.assign(controller, {
    repos,
    actionWrapper: (_req: express.Request, _res: express.Response, action: (au: unknown) => unknown) => action({ churchId: "CHU1", checkAccess: () => true }),
    actionWrapperAnon: (_req: express.Request, _res: express.Response, action: () => unknown) => action(),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return { controller, rows, funds, repos };
}

async function deliver(controller: DonateControllerType, key: string) {
  // Run the provider's real skip rules so the test sees which events it lets through.
  verifyWebhookOnce.push(async () => {
    // The fixture is only the slice of a Stripe event the provider reads.
    verifySignatureOnce.push(async () => ({ id: events[key].eventId, type: events[key].eventType, data: { object: events[key].eventData } }));
    return new StripeGatewayProvider().verifyWebhookSignature({ privateKey: "sk_test", webhookKey: "whsec_test" } as GatewayConfig, { "stripe-signature": "sig" }, {});
  });
  const req: Partial<express.Request<{ provider: string }>> = { params: { provider: "stripe" }, query: { churchId: "CHU1" }, headers: {}, body: { id: events[key].eventId }, protocol: "https", hostname: "api", get: (): undefined => undefined };
  return controller.webhook(req as express.Request<{ provider: string }>, {} as express.Response);
}

describe("DonateController Stripe webhook: one-time card gift", () => {
  beforeEach(() => {
    getPaymentDetails.mock.mockImplementation(async () => ({ method: "Card", methodDetails: "visa ****4242" }));
  });

  it("records one donation when charge.succeeded arrives before payment_intent.succeeded", async () => {
    const { controller, rows } = makeController();
    await deliver(controller, "charge");
    await deliver(controller, "paymentIntent");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, "complete");
  });

  it("records one donation when payment_intent.succeeded arrives before charge.succeeded", async () => {
    const { controller, rows } = makeController();
    await deliver(controller, "paymentIntent");
    await deliver(controller, "charge");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, "complete");
  });

  it("records the gift with its funds and memo when charge.succeeded is the only event the church's endpoint gets", async () => {
    const { controller, rows, funds } = makeController();
    await deliver(controller, "funded");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].transactionId, "pi_1");
    assert.equal(rows[0].status, "complete");
    assert.equal(rows[0].memo, "Roof");
    assert.deepEqual(funds[0].map((f) => [f.fundId, f.amount]), [["FUN2", 100], ["FUN3", 23.01]]);
  });

  it("adds the funds on redelivery when the first charge.succeeded died after saving the gift", async () => {
    const { controller, rows, funds, repos } = makeController();
    rows.push({ id: "DON1", transactionId: "pi_1", status: "complete" });
    repos.fundDonation.loadByDonationId.mock.mockImplementation(async () => []);
    await deliver(controller, "funded");
    assert.equal(rows.length, 1);
    assert.deepEqual(funds.map((f) => f.length), [2]);
  });

  it("completes a pending bank gift from charge.succeeded", async () => {
    const { controller, rows } = makeController();
    await deliver(controller, "bankPending");
    assert.equal(rows[0].status, "pending");
    await deliver(controller, "funded");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, "complete");
  });

  it("leaves a recurring charge to its invoice, and a card hold until it is captured", async () => {
    const { controller, rows } = makeController();
    await deliver(controller, "recurring");
    await deliver(controller, "hold");
    assert.equal(rows.length, 0);
  });

  it("credits a registration charge under its PaymentIntent id and logs no gift", async () => {
    const { controller, rows } = makeController();
    creditRegistrationPayment.mock.resetCalls();
    await deliver(controller, "registrationCharge");
    await deliver(controller, "registrationIntent");
    // The registration keeps one payment per transaction id, so both events must name the same one.
    assert.deepEqual(creditRegistrationPayment.mock.calls.map((c) => c.arguments[1].transactionId), ["pi_1", "pi_1"]);
    assert.equal(rows.length, 0);
  });

  it("still records a legacy charge that has no PaymentIntent", async () => {
    const { controller, rows } = makeController();
    await deliver(controller, "legacy");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].transactionId, "ch_2");
  });

  it("records one donation when both events are delivered at the same time", async () => {
    const { controller, rows } = makeController();
    await Promise.all([deliver(controller, "charge"), deliver(controller, "paymentIntent")]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].transactionId, "pi_1");
  });
});

describe("DonateController import missing gifts: Stripe charges older than its event history", () => {
  const DAY = 86400;
  const now = Math.floor(Date.UTC(2026, 11, 28, 12) / 1000);
  const old = now - 40 * DAY;
  const stripeCharge = (id: string, more: Record<string, unknown> = {}) => ({ ...charge, id, payment_intent: id.replace("ch_", "pi_"), status: "succeeded", captured: true, created: old, ...more });
  let charges: ReturnType<typeof stripeCharge>[] = [];
  const chargeQueries: { created: { gte: number; lte: number }; starting_after?: string }[] = [];
  const stripeHelper = StripeHelper as unknown as { getStripeObj: unknown };
  const realStripe = stripeHelper.getStripeObj;

  beforeEach(() => {
    mock.timers.enable({ apis: ["Date"], now: now * 1000 });
    getPaymentDetails.mock.mockImplementation(async () => ({ method: "Card", methodDetails: "4242" }));
    chargeQueries.length = 0;
    stripeHelper.getStripeObj = () => ({
      events: { list: async () => ({ data: [] as unknown[], has_more: false }) },
      // Two to a page, newest first, as Stripe pages them.
      charges: {
        list: async (params: (typeof chargeQueries)[number]) => {
          chargeQueries.push(params);
          const inRange = charges.filter((c) => c.created >= params.created.gte && c.created <= params.created.lte);
          const from = params.starting_after ? inRange.findIndex((c) => c.id === params.starting_after) + 1 : 0;
          return { data: inRange.slice(from, from + 2), has_more: inRange.length > from + 2 };
        }
      }
    });
  });
  afterEach(() => {
    mock.timers.reset();
    stripeHelper.getStripeObj = realStripe;
  });

  const replay = async (controller: DonateControllerType, dryRun: boolean, startDate = "2026-11-01", endDate = "2026-12-28") =>
    (await controller.replayStripeEvents({ body: { startDate, endDate, dryRun } } as express.Request<{}, {}, { startDate: string; endDate: string; dryRun?: boolean }>, {} as express.Response)) as {
      results: { eventId: string; status: string; error?: string }[];
    };

  it("imports each missing gift once across pages, and none on a second run", async () => {
    charges = [stripeCharge("ch_1"), stripeCharge("ch_2"), stripeCharge("ch_3")];
    const { controller, rows } = makeController();
    assert.deepEqual((await replay(controller, true)).results.map((r) => r.status), ["new", "new", "new"]);
    assert.equal(rows.length, 0);
    assert.deepEqual((await replay(controller, false)).results.map((r) => r.status), ["imported", "imported", "imported"]);
    assert.deepEqual(rows.map((r) => r.transactionId), ["pi_1", "pi_2", "pi_3"]);
    assert.deepEqual((await replay(controller, false)).results.map((r) => r.status), ["already_imported", "already_imported", "already_imported"]);
    assert.equal(rows.length, 3);
  });

  it("leaves out failed charges and holds, and skips recurring, refunded and disputed ones with a reason", async () => {
    charges = [
      stripeCharge("ch_1", { status: "failed" }),
      stripeCharge("ch_2", { captured: false }),
      stripeCharge("ch_3", { invoice: "in_3" }),
      stripeCharge("ch_4", { amount_refunded: 500 }),
      stripeCharge("ch_5", { disputed: true })
    ];
    const { results } = await replay(makeController().controller, true);
    assert.deepEqual(results.map((r) => [r.eventId, r.status]), [["ch_3", "skipped"], ["ch_4", "skipped"], ["ch_5", "skipped"]]);
    assert.ok(results.every((r) => r.error));
  });

  it("reads charges only for the part of the range Stripe's events no longer cover", async () => {
    charges = [];
    await replay(makeController().controller, true, "2026-12-20", "2026-12-28");
    assert.equal(chargeQueries.length, 0);
    await replay(makeController().controller, true, "2026-01-01", "2026-12-28");
    // Gifts carry transaction ids from early 2026; before that a recorded gift could look missing.
    assert.deepEqual(chargeQueries.map((q) => q.created), [{ gte: Date.UTC(2026, 1, 1) / 1000, lte: now - 29 * DAY }]);
  });
});
