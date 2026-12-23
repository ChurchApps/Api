import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type { GatewayConfig, GatewayPaymentRequest, GivingRepos } from "../IGatewayProvider.js";
import type { Donation } from "../../../../modules/giving/models/index.js";
import { assertObjectContains } from "../../../../__tests__/assertHelpers.js";

mock.module("../../../modules/index.js", { exports: { getMembershipModuleGateway: () => ({ loadChurch: async () => ({ timeZone: "America/Chicago" }) }) } });
mock.module("../../Environment.js", { exports: { Environment: { membershipApi: "http://test" } } });
const post = mock.fn(async (..._args: unknown[]) => ({ data: "response=1&transactionid=9001" }));
mock.module("axios", { exports: { default: { post } } });
const createIntent = mock.fn(async (..._args: unknown[]) => ({ id: "pi_1", status: "succeeded" }));
const createEndpoint = mock.fn(async (..._args: unknown[]) => ({ id: "we_1", secret: "whsec" }));
const stripeOptions: { apiVersion?: string }[] = [];
mock.module("stripe", {
  exports: {
    default: class Stripe {
      paymentIntents = { create: createIntent };
      webhookEndpoints = { create: createEndpoint };
      constructor(_key: string, options: { apiVersion?: string }) { stripeOptions.push(options); }
    }
  }
});

const { StripeGatewayProvider } = await import("../StripeGatewayProvider.js");
const { KingdomFundingGatewayProvider } = await import("../KingdomFundingGatewayProvider.js");
const { PayPalGatewayProvider } = await import("../PayPalGatewayProvider.js");
const { PaystackGatewayProvider } = await import("../PaystackGatewayProvider.js");
const { PayPalHelper } = await import("../../PayPalHelper.js");

const config = { churchId: "CHU1", gatewayId: "GAT1", privateKey: "sk", publicKey: "pk", webhookKey: "wh", settings: {} } as GatewayConfig;
const request = (extra: Partial<GatewayPaymentRequest> = {}): GatewayPaymentRequest => ({ type: "card", id: "pm_1", amount: 45, currency: "usd", funds: [], idempotencyKey: "key-1", registration: { id: "REG1", kind: "balance" }, ...extra });

beforeEach(() => [post, createIntent, createEndpoint].forEach((f) => f.mock.resetCalls()));

describe("registration charges at the gateway", () => {
  it("Stripe: tags the PaymentIntent, uses the key, and reads the tag back", async () => {
    const stripe = new StripeGatewayProvider();
    await stripe.processCharge(config, request());
    const [payment, options] = createIntent.mock.calls[0].arguments as [{ metadata: Record<string, string> }, unknown];
    assertObjectContains(payment.metadata, { registrationId: "REG1", registrationKind: "balance" });
    assert.deepEqual(options, { idempotencyKey: "key-1" });
    assert.deepEqual(stripe.getRegistrationPayment({ id: "pi_1", object: "payment_intent", amount: 4500, amount_received: 4500, currency: "usd", metadata: payment.metadata }), { registrationId: "REG1", kind: "balance", transactionId: "pi_1", amount: 45, currency: "usd" });
  });

  it("Stripe: leaves a gift untagged and uses the key the donate route made", async () => {
    await new StripeGatewayProvider().processCharge(config, request({ registration: undefined, funds: [{ id: "F1", amount: 45 }] }));
    assert.deepEqual(createIntent.mock.calls[0].arguments[1], { idempotencyKey: "key-1" });
    assert.equal("registrationId" in (createIntent.mock.calls[0].arguments[0] as { metadata: object }).metadata, false);
    assert.equal(new StripeGatewayProvider().getRegistrationPayment({ id: "pi_1", metadata: { funds: "[{\"id\":\"F1\",\"amount\":45}]" } }), null);
  });

  it("Kingdom Funding: carries the registration in the order id", async () => {
    const kf = new KingdomFundingGatewayProvider();
    await kf.processCharge(config, request());
    await kf.processCharge(config, request({ type: "bank", id: undefined, routing_number: "1", account_number: "2" }));
    for (const call of post.mock.calls) assert.equal(new URLSearchParams(call.arguments[1] as string).get("orderid"), "registration-balance-REG1");
    assertObjectContains(kf.getRegistrationPayment({ id: "9001", amount: "45.00", order_id: "registration-balance-REG1" }), { registrationId: "REG1", kind: "balance", transactionId: "9001", amount: 45 });
    assert.equal(kf.getRegistrationPayment({ id: "9001", amount: "45.00", order_id: "DON1" }), null);
  });

  it("Paystack and PayPal: tell a registration from a gift but never trust the browser for which one", () => {
    const paystack = new PaystackGatewayProvider();
    assert.deepEqual(paystack.getRegistrationPayment({ reference: "ref_1", amount: 4500, currency: "NGN", metadata: { funds: [], registrationId: "REG1" } as never }), { transactionId: "ref_1", amount: 45, currency: "NGN" });
    assert.equal(paystack.getRegistrationPayment({ reference: "ref_1", amount: 4500 }), null);
    const paypal = new PayPalGatewayProvider();
    assert.deepEqual(paypal.getRegistrationPayment({ id: "CAP1", custom_id: "[]", amount: { value: "45.00", currency_code: "EUR" } }), { transactionId: "CAP1", amount: 45, currency: "EUR" });
    assert.equal(paypal.getRegistrationPayment({ id: "CAP1", custom_id: "[{\"id\":\"F1\"}]" }), null);
  });

  it("PayPal: refuses a capture in another currency than the registration's", async (t) => {
    t.mock.method(console, "error", () => {});
    t.mock.method(PayPalHelper, "captureOrder", async () => ({ purchase_units: [{ payments: { captures: [{ id: "CAP1", status: "COMPLETED", amount: { value: "45.00", currency_code: "MXN" } }] } }] }));
    assert.equal((await new PayPalGatewayProvider().processCharge(config, request())).success, false);
    assert.equal((await new PayPalGatewayProvider().processCharge(config, request({ currency: "mxn" }))).success, true);
  });
});

it("creates Stripe webhook endpoints on the API version the client uses", async () => {
  await new StripeGatewayProvider().createWebhookEndpoint(config, "https://api/webhook");
  assert.equal((createEndpoint.mock.calls[0].arguments[0] as { api_version: string }).api_version, "2025-02-24.acacia");
  assert.equal(stripeOptions.at(-1)!.apiVersion, "2025-02-24.acacia");
});

describe("a gift at 8pm Central on December 31", () => {
  const time = "2027-01-01T02:00:00Z";
  const cases = [
    ["Kingdom Funding", new KingdomFundingGatewayProvider(), { id: "1", amount: "25", created_at: time }],
    ["Paystack", new PaystackGatewayProvider(), { reference: "ref", amount: 2500, paid_at: time }],
    ["PayPal", new PayPalGatewayProvider(), { id: "CAP1", amount: { value: "25.00" }, create_time: time }]
  ] as const;
  for (const [name, provider, eventData] of cases) {
    it(`is dated December 31 by ${name}`, async () => {
      const saveOnce = mock.fn(async (d: Donation) => d);
      const getOrCreateCurrent = mock.fn(async (..._args: unknown[]) => ({ id: "B1" }));
      const repos = { donation: { saveOnce, loadByTransactionId: async (): Promise<null> => null }, donationBatch: { getOrCreateCurrent }, fund: { getOrCreateGeneral: async () => ({ id: "GEN" }) }, customer: { load: async (): Promise<null> => null } } as unknown as GivingRepos;
      await provider.logDonation(config, "CHU1", eventData as never, repos, "complete");
      assert.equal(saveOnce.mock.calls[0].arguments[0].donationDate, "2026-12-31");
      assert.deepEqual(getOrCreateCurrent.mock.calls[0].arguments, ["CHU1", "2026-12-31"]);
    });
  }
});
