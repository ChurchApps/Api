import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type express from "express";
import type { GatewayConfig } from "../../../../shared/helpers/gateways/IGatewayProvider.js";
import type { Donation } from "../../models/index.js";
import type { DonateController as DonateControllerType } from "../DonateController.js";

mock.module("../../../../shared/modules/index.js", { exports: { getContentModuleGateway: () => ({ hasRegistrationPayment: async () => false }), getMembershipModuleGateway: () => ({ loadChurch: async (): Promise<null> => null, loadCampusTimeZone: async (): Promise<null> => null }) } });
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
  getRegistrationPayment: (): null => null,
  verifyWebhook: mock.fn(async () => verifyWebhookOnce.shift()?.()),
  classifyWebhookEvent: mock.fn(() => ({ action: "donation", status: "complete" })),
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
const events: Record<string, { eventId: string; eventType: string; eventData: Record<string, unknown> }> = {
  charge: { eventId: "evt_charge", eventType: "charge.succeeded", eventData: charge },
  paymentIntent: { eventId: "evt_pi", eventType: "payment_intent.succeeded", eventData: paymentIntent },
  // A source-based charge from before PaymentIntents: charge.succeeded is its only event.
  legacy: { eventId: "evt_legacy", eventType: "charge.succeeded", eventData: { ...charge, id: "ch_2", payment_intent: null } }
};

function makeController() {
  const rows: Donation[] = [];
  const controller = new DonateController();
  const repos = {
    gateway: { loadAll: mock.fn(async () => [{ id: "GAT1", provider: "Stripe" }]) },
    eventLog: { loadByProviderId: mock.fn(async (): Promise<null> => null) },
    customer: { load: mock.fn(async () => ({ personId: "PER1" })) },
    donationBatch: { getOrCreateCurrent: mock.fn(async () => ({ id: "BAT1" })) },
    fundDonation: { loadByDonationId: mock.fn(async () => [{ id: "FD1" }]) },
    fund: { getOrCreateGeneral: mock.fn(async () => ({ id: "FUN1" })) },
    donation: {
      loadByTransactionId: mock.fn(async (_c: string, id: string) => rows.find((r) => r.transactionId === id) || null),
      saveOnce: mock.fn(async (d: Donation) => { rows.push(d); }),
      updateStatus: mock.fn(async (_c: string, id: string, status: Donation["status"]) => { rows.filter((r) => r.transactionId === id).forEach((r) => { r.status = status; }); })
    }
  };
  Object.assign(controller, {
    repos,
    actionWrapperAnon: (_req: express.Request, _res: express.Response, action: () => unknown) => action(),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return { controller, rows };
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

  it("records the gift from payment_intent.succeeded and leaves its charge.succeeded alone", async () => {
    const first = makeController();
    await deliver(first.controller, "charge");
    const second = makeController();
    await deliver(second.controller, "paymentIntent");
    assert.equal(first.rows.length, 0);
    assert.equal(second.rows[0].transactionId, "pi_1");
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
