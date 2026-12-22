import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import type { GatewayConfig } from "../IGatewayProvider.js";
import type { Donation } from "../../../../modules/giving/models/index.js";
import { assertCalledWith } from "../../../../__tests__/assertHelpers.js";

type AnyFn = (...args: any[]) => any; // eslint-disable-line @typescript-eslint/no-explicit-any
// Mock the stripe constructor so the invoice calls can be inspected.
const Stripe = mock.fn<AnyFn>();
mock.module("../../../modules/index.js", { exports: { getMembershipModuleGateway: () => ({ loadChurch: async () => ({ timeZone: "America/Chicago" }) }) } });
mock.module("stripe", { exports: { default: Stripe } });
// Stub Environment for unit isolation.
mock.module("../../Environment.js", { exports: { Environment: { membershipApi: "http://test" } } });

const { StripeGatewayProvider } = await import("../StripeGatewayProvider.js");

const config = { privateKey: "sk_test" } as GatewayConfig;

describe("StripeGatewayProvider failed recurring payments", () => {
  const provider = new StripeGatewayProvider();

  describe("classifyWebhookEvent", () => {
    it("classifies invoice.payment_failed as a failed donation", () => {
      assert.deepEqual(provider.classifyWebhookEvent("invoice.payment_failed"), { action: "donation", status: "failed" });
    });

    it("still classifies invoice.paid as complete so a failed row can be promoted", () => {
      assert.deepEqual(provider.classifyWebhookEvent("invoice.paid"), { action: "donation", status: "complete" });
    });
  });

  describe("logDonation on a failed invoice", () => {
    const makeRepos = () => ({
      customer: { load: mock.fn(async () => ({ personId: "per1" })) },
      donationBatch: { getOrCreateCurrent: mock.fn(async () => ({ id: "batch1" })) },
      donation: { saveOnce: mock.fn(async (d: Donation) => ({ ...d, id: "don1" })) },
      fundDonation: { save: mock.fn(async () => ({})) },
      subscriptionFunds: { loadForSubscriptionLog: mock.fn(async (_c: string, _s: string) => [{ id: "f1", amount: 25 }]) },
      fund: { getOrCreateGeneral: mock.fn(async () => ({ id: "general" })) }
    });

    it("records the invoice amount due and the subscription's fund split", async () => {
      const repos = makeRepos();
      const invoice = { id: "in_1", customer: "cus_1", subscription: "sub_1", amount_due: 2500, amount_paid: 0, currency: "usd", created: 1756000000 };

      await provider.logDonation(config, "ch1", invoice, repos, "failed");

      const saved = repos.donation.saveOnce.mock.calls[0].arguments[0];
      assert.deepEqual(saved.status, "failed");
      assert.deepEqual(saved.amount, 25);
      assert.deepEqual(saved.transactionId, "in_1");
      assert.deepEqual(saved.personId, "per1");
      assertCalledWith(repos.subscriptionFunds.loadForSubscriptionLog, "ch1", "sub_1");
      assert.equal(repos.fund.getOrCreateGeneral.mock.callCount(), 0);
    });
  });

  describe("retryFailedPayment", () => {
    let mockStripe: { invoices: { pay: ReturnType<typeof mock.fn<AnyFn>> } };

    beforeEach(() => {
      mockStripe = { invoices: { pay: mock.fn<AnyFn>(async () => ({ id: "in_1", status: "paid" })) } };
      Stripe.mock.mockImplementation(function () { return mockStripe; });
    });

    afterEach(() => Stripe.mock.resetCalls());

    it("pays the invoice and reports success", async () => {
      const result = await provider.retryFailedPayment(config, { transactionId: "in_1" });
      assertCalledWith(mockStripe.invoices.pay, "in_1");
      assert.deepEqual(result, { success: true });
    });

    it("reports the gateway error instead of throwing", async () => {
      mockStripe.invoices.pay.mock.mockImplementation(async () => { throw new Error("Your card was declined."); });
      const result = await provider.retryFailedPayment(config, { transactionId: "in_1" });
      assert.deepEqual(result, { success: false, error: "Your card was declined." });
    });

    it("refuses ids that are not subscription invoices", async () => {
      const result = await provider.retryFailedPayment(config, { transactionId: "ch_1" });
      assert.equal(result.success, false);
      assert.equal(mockStripe.invoices.pay.mock.callCount(), 0);
    });
  });
});
