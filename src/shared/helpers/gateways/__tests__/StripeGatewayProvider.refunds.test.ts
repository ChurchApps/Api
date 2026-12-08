import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import type { GatewayConfig } from "../IGatewayProvider.js";
import { assertCalledWith } from "../../../../__tests__/assertHelpers.js";

type AnyFn = (...args: any[]) => any; // eslint-disable-line @typescript-eslint/no-explicit-any
// Mock the stripe constructor so the refund calls can be inspected.
const Stripe = mock.fn<AnyFn>();
mock.module("stripe", { exports: { default: Stripe } });
// Stub Environment for unit isolation.
mock.module("../../Environment.js", { exports: { Environment: { membershipApi: "http://test" } } });

const { StripeGatewayProvider } = await import("../StripeGatewayProvider.js");

const config = { privateKey: "sk_test" } as GatewayConfig;

describe("StripeGatewayProvider refunds", () => {
  const provider = new StripeGatewayProvider();

  it("advertises refund support", () => {
    assert.equal(provider.capabilities.supportsRefunds, true);
    assert.equal(provider.capabilities.supportsPartialRefunds, false);
  });

  describe("classifyWebhookEvent", () => {
    it("classifies charge.refunded as a refunded donation", () => {
      assert.deepEqual(provider.classifyWebhookEvent("charge.refunded"), { action: "donation", status: "refunded" });
    });

    it("classifies charge.dispute.closed as a refunded donation", () => {
      assert.deepEqual(provider.classifyWebhookEvent("charge.dispute.closed"), { action: "donation", status: "refunded" });
    });

    it("still classifies charge.succeeded as complete", () => {
      assert.deepEqual(provider.classifyWebhookEvent("charge.succeeded"), { action: "donation", status: "complete" });
    });
  });

  describe("refundCharge", () => {
    let mockStripe: { refunds: { create: ReturnType<typeof mock.fn<AnyFn>> } };

    beforeEach(() => {
      mockStripe = { refunds: { create: mock.fn<AnyFn>(async () => ({ id: "re_1", status: "succeeded" })) } };
      Stripe.mock.mockImplementation(function () { return mockStripe; });
    });

    afterEach(() => Stripe.mock.resetCalls());

    it("refunds a payment intent id by payment_intent", async () => {
      const result = await provider.refundCharge(config, "pi_1");
      assertCalledWith(mockStripe.refunds.create, { payment_intent: "pi_1" });
      assert.deepEqual(result, { success: true, refundId: "re_1" });
    });

    it("refunds a charge id by charge", async () => {
      const result = await provider.refundCharge(config, "ch_1");
      assertCalledWith(mockStripe.refunds.create, { charge: "ch_1" });
      assert.equal(result.success, true);
    });

    it("sends a partial amount in minor units with the idempotency key", async () => {
      const result = await provider.refundCharge(config, "pi_1", { amount: 12.34, currency: "usd", idempotencyKey: "key1" });
      assertCalledWith(mockStripe.refunds.create, { payment_intent: "pi_1", amount: 1234 }, { idempotencyKey: "key1" });
      assert.equal(result.success, true);
    });

    it("keeps zero-decimal currencies in whole units", async () => {
      await provider.refundCharge(config, "pi_1", { amount: 500, currency: "jpy" });
      assertCalledWith(mockStripe.refunds.create, { payment_intent: "pi_1", amount: 500 });
    });

    it("refuses ids that are not charges", async () => {
      const result = await provider.refundCharge(config, "in_1");
      assert.equal(result.success, false);
      assert.equal(mockStripe.refunds.create.mock.callCount(), 0);
    });

    it("reports a failed refund instead of claiming success", async () => {
      mockStripe.refunds.create.mock.mockImplementation(async () => ({ id: "re_1", status: "failed" }));
      const result = await provider.refundCharge(config, "pi_1");
      assert.deepEqual(result, { success: false, error: "Refund failed" });
    });

    it("reports the gateway error instead of throwing", async () => {
      mockStripe.refunds.create.mock.mockImplementation(async () => { throw new Error("Charge has already been refunded."); });
      const result = await provider.refundCharge(config, "pi_1");
      assert.deepEqual(result, { success: false, error: "Charge has already been refunded." });
    });
  });
});
