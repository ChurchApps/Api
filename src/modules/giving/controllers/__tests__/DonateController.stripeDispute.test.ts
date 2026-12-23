import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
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
// jest.requireActual: the real helpers, loaded after the mocks above.
const { StripeHelper } = await import("../../../../shared/helpers/StripeHelper.js");
const { StripeGatewayProvider } = await import("../../../../shared/helpers/gateways/StripeGatewayProvider.js");
const GatewayService = {
  getProviderFromGateway: mock.fn(() => ({ capabilities: { supportsWebhooks: true } })),
  getRegistrationPayment: (): null => null,
  getRefund: (_gateway: unknown, eventData: unknown) => new StripeGatewayProvider().getRefund(eventData as never),
  verifyWebhook: mock.fn<(...args: unknown[]) => Promise<unknown>>(),
  classifyWebhookEvent: (_gateway: unknown, eventType: string) => new StripeGatewayProvider().classifyWebhookEvent(eventType),
  logEvent: mock.fn<(...args: unknown[]) => Promise<void>>(),
  logDonation: mock.fn(),
  updateDonationStatus: (_gateway: unknown, churchId: string, transactionId: string, status: "pending" | "complete" | "failed" | "refunded", repos: unknown) => StripeHelper.updateDonationStatus(churchId, transactionId, status, repos as never)
};
mock.module("../../../../shared/helpers/GatewayService.js", { exports: { GatewayService } });

const { DonateController } = await import("../DonateController.js");

// jest.spyOn(StripeHelper, "verifySignature"): calls through until a test queues a one-off result.
const verifySignature = mock.method(StripeHelper as unknown as { verifySignature: (...args: unknown[]) => Promise<unknown> }, "verifySignature");

const dispute = (status: string, extra: Record<string, unknown> = {}) => ({ id: "dp_1", object: "dispute", charge: "ch_1", payment_intent: "pi_1", amount: 5000, currency: "usd", created: 1762600000, status, ...extra });

function makeController(seed: Donation[]) {
  const rows: Donation[] = seed.map((d) => ({ ...d }));
  const seenEvents = new Set<string>();
  const controller = new DonateController();
  const repos = {
    gateway: { loadAll: mock.fn(async () => [{ id: "GAT1", provider: "Stripe" }]) },
    eventLog: { loadByProviderId: mock.fn(async (_c: string, id: string) => (seenEvents.has(id) ? { id } : null)) },
    donation: {
      loadByTransactionId: mock.fn(async (churchId: string, id: string) => rows.find((r) => r.churchId === churchId && r.transactionId === id) || null),
      saveOnce: mock.fn(),
      updateStatus: mock.fn(async (churchId: string, id: string, status: Donation["status"]) => { rows.filter((r) => r.churchId === churchId && r.transactionId === id).forEach((r) => { r.status = status; }); })
    }
  };
  GatewayService.logEvent.mock.mockImplementation(async (_g: unknown, _c: unknown, body: unknown) => { seenEvents.add((body as { id: string }).id); });
  Object.assign(controller, {
    repos,
    actionWrapperAnon: (_req: express.Request, _res: express.Response, action: () => unknown) => action(),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return { controller, rows, repos };
}

async function deliver(controller: DonateControllerType, eventId: string, eventData: Record<string, unknown>, churchId = "CHU1") {
  GatewayService.verifyWebhook.mock.mockImplementationOnce(async () => {
    verifySignature.mock.mockImplementationOnce(async () => ({ id: eventId, type: "charge.dispute.closed", data: { object: eventData } }));
    return new StripeGatewayProvider().verifyWebhookSignature({ privateKey: "sk_test", webhookKey: "whsec_test" } as GatewayConfig, { "stripe-signature": "sig" }, {});
  });
  const req: Partial<express.Request<{ provider: string }>> = { params: { provider: "stripe" }, query: { churchId }, headers: {}, body: { id: eventId }, protocol: "https", hostname: "api", get: (): undefined => undefined };
  return controller.webhook(req as express.Request<{ provider: string }>, {} as express.Response);
}

describe("DonateController Stripe webhook: charge.dispute.closed", () => {
  const gift = (overrides: Partial<Donation> = {}): Donation => ({ id: "DON1", churchId: "CHU1", transactionId: "pi_1", status: "complete", ...overrides });

  it("marks the gift refunded when the dispute is lost", async () => {
    const { controller, rows } = makeController([gift()]);
    await deliver(controller, "evt_1", dispute("lost"));
    assert.equal(rows[0].status, "refunded");
  });

  it("matches a gift stored under its charge id", async () => {
    const { controller, rows } = makeController([gift({ transactionId: "ch_1" })]);
    await deliver(controller, "evt_1", dispute("lost", { payment_intent: null }));
    assert.equal(rows[0].status, "refunded");
  });

  it("leaves the gift alone when the dispute is won or closed otherwise", async () => {
    const { controller, rows, repos } = makeController([gift()]);
    await deliver(controller, "evt_won", dispute("won"));
    await deliver(controller, "evt_warn", dispute("warning_closed"));
    assert.equal(rows[0].status, "complete");
    assert.equal(repos.donation.updateStatus.mock.callCount(), 0);
  });

  it("handles the same event delivered twice", async () => {
    const { controller, rows, repos } = makeController([gift()]);
    const first = await deliver(controller, "evt_1", dispute("lost"));
    const second = await deliver(controller, "evt_1", dispute("lost"));
    assert.deepEqual(first, { obj: {}, status: 200 });
    assert.deepEqual(second, { obj: {}, status: 200 });
    assert.equal(repos.donation.updateStatus.mock.callCount(), 1);
    assert.equal(rows[0].status, "refunded");
  });

  it("does nothing for a charge it never recorded", async () => {
    const { controller, rows, repos } = makeController([gift({ transactionId: "pi_other" })]);
    const result = await deliver(controller, "evt_1", dispute("lost"));
    assert.deepEqual(result, { obj: {}, status: 200 });
    assert.equal(repos.donation.saveOnce.mock.callCount(), 0);
    assert.equal(GatewayService.logDonation.mock.callCount(), 0);
    assert.equal(rows[0].status, "complete");
  });

  it("never touches another church's gift with the same charge", async () => {
    const { controller, rows } = makeController([gift({ churchId: "CHU2" })]);
    await deliver(controller, "evt_1", dispute("lost"), "CHU1");
    assert.equal(rows[0].status, "complete");
  });
});
