// Multi-currency integration tests (skipped unless STRIPE_INTEGRATION_TESTS=1 and STRIPE_TEST_SECRET_KEY set).
// Run: STRIPE_INTEGRATION_TESTS=1 STRIPE_TEST_SECRET_KEY=sk_test_... yarn test:node src/shared/helpers/__tests__/StripeHelper.integration.test.ts
// On Windows PowerShell: $env:STRIPE_INTEGRATION_TESTS="1"; $env:STRIPE_TEST_SECRET_KEY="sk_test_..."; yarn test:node src/shared/helpers/__tests__/StripeHelper.integration.test.ts
// Note: creates real test-mode resources (sandboxed, no money moves).
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";

// node:test has no global stripe mock, so these tests use the real SDK.
const RUN_INTEGRATION = process.env.STRIPE_INTEGRATION_TESTS === "1";
const SECRET_KEY = process.env.STRIPE_TEST_SECRET_KEY || "";

// Skip each test (not the describe) when disabled: node:test's describe.skip would not even list the tests,
// so they are still reported as skipped, as Jest's describe.skip did.
const skip = !(RUN_INTEGRATION && SECRET_KEY);

describe("Stripe integration: USD + GBP", () => {
  // Lazy-import to load the real Stripe module only when the tests run.
  let StripeHelper: typeof import("../StripeHelper.js").StripeHelper;

  let customerId: string;
  let productId: string;

  before(async () => {
    if (skip) return;
    ({ StripeHelper } = await import("../StripeHelper.js"));
    customerId = await StripeHelper.createCustomer(
      SECRET_KEY,
      `currency-test-${Date.now()}@example.com`,
      "Currency Test Customer"
    );
    productId = await StripeHelper.createProduct(SECRET_KEY, "TESTCHURCH1");
  }, { timeout: 30000 });

  describe("one-time PaymentIntent (test card pm_card_visa)", () => {
    const cases: [string, number][] = [
      ["usd", 25.00],
      ["gbp", 25.00]
    ];
    for (const [currency, amount] of cases) {
      it(`creates a ${currency} PaymentIntent that succeeds`, { skip, timeout: 30000 }, async () => {
        // pm_card_visa is a Stripe preset test PaymentMethod that auto-confirms (Visa 4242 success).
        const result = await StripeHelper.donate(SECRET_KEY, {
          amount,
          currency,
          customer: customerId,
          payment_method: "pm_card_visa",
          confirm: true,
          automatic_payment_methods: { enabled: true, allow_redirects: "never" },
          metadata: { funds: "[]", notes: "integration test" }
        });

        assert.notEqual(result, undefined);
        assert.equal(result.currency, currency);
        // Amount stored in smallest units: 25.00 -> 2500 cents.
        assert.equal(result.amount, 2500);
        assert.equal(result.status, "succeeded");
      });
    }
  });

  describe("recurring subscription", () => {
    const cases: [string][] = [
      ["usd"],
      ["gbp"]
    ];
    for (const [currency] of cases) {
      it(`creates a ${currency} subscription with the correct currency on the price`, { skip, timeout: 60000 }, async () => {
        // Create a payment method for the test customer (subscriptions need one attached).
        const { default: Stripe } = await import("stripe");
        const stripe = new Stripe(SECRET_KEY, { apiVersion: "2025-02-24.acacia" });

        const pm = await stripe.paymentMethods.create({
          type: "card",
          card: { token: "tok_visa" }
        });
        await stripe.paymentMethods.attach(pm.id, { customer: customerId });

        const subscription = await StripeHelper.createSubscription(SECRET_KEY, {
          customer: customerId,
          metadata: { funds: "[]" },
          productId,
          interval: { interval: "month", interval_count: 1 },
          amount: 10,
          payment_method_id: pm.id,
          type: "card",
          currency
        });

        assert.match(subscription.id, /^sub_/);
        const price = subscription.items.data[0].price;
        assert.equal(price.currency, currency);
        assert.equal(price.unit_amount, 1000); // 10.00 -> 1000 minor units
        await stripe.subscriptions.cancel(subscription.id); // Clean up for subsequent runs.
      });
    }
  });
});
