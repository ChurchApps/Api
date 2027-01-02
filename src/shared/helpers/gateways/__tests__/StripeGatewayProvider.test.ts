import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import type Stripe from "stripe";
import type { GatewayConfig } from "../IGatewayProvider.js";
import { assertCalledWithMatching } from "../../../../__tests__/assertHelpers.js";

// Stub the Environment helper for unit isolation.
mock.module("../../Environment.js", { exports: { Environment: { membershipApi: "http://test" } } });
// There is no global stripe mock, so stub the constructor here.
mock.module("stripe", { exports: { default: mock.fn(function () { return {}; }) } });

const { StripeGatewayProvider } = await import("../StripeGatewayProvider.js");
const { StripeHelper } = await import("../../StripeHelper.js");

// jest.restoreAllMocks() for the spies only: mock.restoreAll() would also undo this file's mock.module registrations.
const spies: { mock: { restore(): void } }[] = [];
const spy = <T extends { mock: { restore(): void } }>(m: T) => { spies.push(m); return m; };
const restoreSpies = () => { for (const s of spies.splice(0)) s.mock.restore(); };

// toBeCloseTo(expected, 2)
const assertCloseTo = (actual: number, expected: number) => assert.ok(Math.abs(actual - expected) < 0.005, `expected ${actual} to be close to ${expected}`);

describe("StripeGatewayProvider.calculateFees", () => {
  const provider = new StripeGatewayProvider();

  // When churchId is empty, the helper skips the membership-api lookup
  // and uses the built-in Stripe rate table.
  describe("card fees by currency (no church overrides)", () => {
    // Stripe rates: 2.9% + fixed
    // Formula: round(((amount + fixed) / (1 - 0.029) - amount) * 100) / 100
    const cases: [string, number, number][] = [
      ["USD", 100, 3.30],   // (100.30 / 0.971) - 100 = 3.2956 -> 3.30
      ["GBP", 100, 3.19],   // (100.20 / 0.971) - 100 = 3.1926 -> 3.19
      ["EUR", 100, 3.24],   // (100.25 / 0.971) - 100 = 3.2441 -> 3.24
      ["JPY", 10000, 329.56],  // (10030 / 0.971) - 10000 = 329.557 -> 329.56
      ["INR", 100, 6.08]    // (103 / 0.971) - 100 = 6.0762 -> 6.08
    ];
    for (const [currency, amount, expected] of cases) {
      it(`${currency} on amount ${amount} returns ${expected}`, async () => {
        const fee = await provider.calculateFees(amount, "", currency);
        assertCloseTo(fee, expected);
      });
    }

    it("treats currency case-insensitively", async () => {
      const upper = await provider.calculateFees(100, "", "GBP");
      const lower = await provider.calculateFees(100, "", "gbp");
      assert.deepEqual(upper, lower);
    });

    it("falls back to USD for unknown currencies", async () => {
      const usd = await provider.calculateFees(100, "", "USD");
      const xyz = await provider.calculateFees(100, "", "XYZ");
      assert.deepEqual(xyz, usd);
    });

    it("defaults to USD when currency is omitted", async () => {
      const explicit = await provider.calculateFees(100, "", "USD");
      const defaulted = await provider.calculateFees(100, "");
      assert.deepEqual(defaulted, explicit);
    });
  });

  describe("ACH/bank fees", () => {
    it("uses 0.8% capped at $5 regardless of currency (USD)", async () => {
      const fee = await provider.calculateFees(100, "", "USD", "bank");
      // 100 / 0.992 - 100 = 0.806... rounded to 0.81
      assertCloseTo(fee, 0.81);
    });

    it("caps the bank fee at $5 for large amounts", async () => {
      const fee = await provider.calculateFees(100000, "", "USD", "bank");
      assert.deepEqual(fee, 5);
    });

    it("uses PAD pricing (1% + C$0.40, cap C$5) for CAD", async () => {
      // (100.40 / 0.99) - 100 = 1.4141 -> 1.41
      assertCloseTo(await provider.calculateFees(100, "", "CAD", "bank"), 1.41);
      assert.deepEqual(await provider.calculateFees(100000, "", "CAD", "bank"), 5);
    });
  });
});

describe("StripeGatewayProvider.logEvent", () => {
  it("records the event id and type when the webhook passes the raw body", async () => {
    const save = mock.fn();
    const raw = Buffer.from(JSON.stringify({ id: "evt_1", type: "invoice.paid" }));
    await new StripeGatewayProvider().logEvent("C1", raw, { billing_reason: "subscription_cycle", status: "paid", created: 1, customer: "cus_1" }, { eventLog: { save } });
    assertCalledWithMatching(save, { providerId: "evt_1", eventType: "invoice.paid" });
  });
});

describe("StripeGatewayProvider.verifyWebhookSignature", () => {
  it("rejects every event when the church has no webhook secret", async () => {
    const result = await new StripeGatewayProvider().verifyWebhookSignature({ privateKey: "sk_test", webhookKey: "" } as GatewayConfig, { "stripe-signature": "t=1,v1=abc" }, "{}");
    assert.equal(result.success, false);
  });
});

describe("StripeGatewayProvider.listReplayEvents", () => {
  it("skips subscription payment intents that carry no invoice field", async () => {
    const pi = { id: "evt_pi", type: "payment_intent.succeeded", created: 1, data: { object: { id: "pi_1", amount: 20000, customer: "cus_1", description: "Subscription update" } } };
    const oneTime = { id: "evt_pi2", type: "payment_intent.succeeded", created: 1, data: { object: { id: "pi_2", amount: 5000, customer: "cus_1" } } };
    spy(mock.method(StripeHelper, "listEvents", async () => [pi, oneTime] as Stripe.Event[]));
    const [sub, gift] = await new StripeGatewayProvider().listReplayEvents({ privateKey: "sk_test" } as GatewayConfig, 0, 1);
    assert.ok(sub.skipReason);
    assert.equal(gift.skipReason, undefined);
  });
});

describe("StripeGatewayProvider donor memo", () => {
  const provider = new StripeGatewayProvider();
  afterEach(() => restoreSpies());

  it("sends the online form's memo as metadata.memo on a one-time charge", async () => {
    const donate = spy(mock.method(StripeHelper, "donate", async () => ({ id: "pi_1", status: "succeeded" } as Stripe.Response<Stripe.PaymentIntent>)));
    await provider.processCharge({ privateKey: "sk" } as GatewayConfig, { amount: 10, customerId: "cus_1", funds: [], notes: "Youth trip", type: "card", id: "pm_1" });
    assert.deepEqual(donate.mock.calls[0].arguments[1].metadata, { funds: "[]", memo: "Youth trip" });
  });

  it("sends the memo as metadata.memo on a new subscription", async () => {
    const create = spy(mock.method(StripeHelper, "createSubscription", async () => ({ id: "sub_1" } as Stripe.Response<Stripe.Subscription>)));
    await provider.createSubscription({ privateKey: "sk", productId: "prod" } as GatewayConfig, { id: "pm_1", amount: 10, customerId: "cus_1", notes: "Benevolence" });
    assert.deepEqual(create.mock.calls[0].arguments[1].metadata, { memo: "Benevolence" });
  });
});

describe("StripeGatewayProvider.processCharge when Stripe asks for another step", () => {
  const provider = new StripeGatewayProvider();
  const config = { privateKey: "sk" } as GatewayConfig;
  const waiting = { id: "pi_1", status: "requires_action", client_secret: "pi_1_secret" } as Stripe.Response<Stripe.PaymentIntent>;
  const gift = (type: string) => ({ amount: 10, customerId: "cus_1", funds: [], type, id: "pm_1" });
  afterEach(restoreSpies);

  it("fails a gift from an unverified bank account and cancels the payment", async () => {
    spy(mock.method(StripeHelper, "donate", async () => waiting));
    const cancel = spy(mock.method(StripeHelper, "cancelPaymentIntent", async () => waiting));
    const result = await provider.processCharge(config, gift("bank"));
    assert.equal(result.success, false);
    assert.equal(result.needsVerification, true);
    assert.match(result.error, /bank account has not been verified/);
    assert.deepEqual(cancel.mock.calls.map((c) => c.arguments), [["sk", "pi_1"]]);
  });

  it("still fails the bank gift when the cancel does not go through", async () => {
    spy(mock.method(console, "error", () => undefined));
    spy(mock.method(StripeHelper, "donate", async () => waiting));
    spy(mock.method(StripeHelper, "cancelPaymentIntent", async () => { throw new Error("already canceled"); }));
    const result = await provider.processCharge(config, gift("bank"));
    assert.equal(result.success, false);
    assert.match(result.error, /bank account has not been verified/);
  });

  it("hands a card's security check to the donor", async () => {
    spy(mock.method(StripeHelper, "donate", async () => waiting));
    const cancel = spy(mock.method(StripeHelper, "cancelPaymentIntent", async () => waiting));
    const result = await provider.processCharge(config, gift("card"));
    assert.equal(result.success, true);
    assert.equal(result.data.client_secret, "pi_1_secret");
    assert.equal(cancel.mock.callCount(), 0);
  });

  it("accepts a bank gift that is processing", async () => {
    spy(mock.method(StripeHelper, "donate", async () => ({ id: "pi_1", status: "processing" } as Stripe.Response<Stripe.PaymentIntent>)));
    assert.equal((await provider.processCharge(config, gift("bank"))).success, true);
  });
});

describe("StripeGatewayProvider.createSubscription when Stripe cannot take the first payment", () => {
  const provider = new StripeGatewayProvider();
  const config = { privateKey: "sk", productId: "prod" } as GatewayConfig;
  const gift = (type: string) => ({ amount: 10, customerId: "cus_1", type, id: "pm_1" });
  const answer = (status: string, cancelSucceeds = true) => {
    spy(mock.method(console, "error", () => undefined));
    spy(mock.method(StripeHelper, "createSubscription", async () => ({ id: "sub_1", status, latest_invoice: "in_1" } as Stripe.Response<Stripe.Subscription>)));
    return {
      cancel: spy(mock.method(StripeHelper, "deleteSubscription", async () => { if (!cancelSucceeds) throw new Error("gateway down"); return {} as never; })),
      voided: spy(mock.method(StripeHelper, "voidInvoice", async () => ({}) as never))
    };
  };
  afterEach(restoreSpies);

  it("cancels a bank gift and voids its first invoice", async () => {
    const { cancel, voided } = answer("incomplete");
    const result = await provider.createSubscription(config, gift("bank"));
    assert.equal(result.success, false);
    assert.equal(result.needsVerification, true);
    assert.match(result.error, /could not be started from this bank account/);
    assert.deepEqual(cancel.mock.calls.map((c) => c.arguments), [["sk", "sub_1"]]);
    assert.deepEqual(voided.mock.calls.map((c) => c.arguments), [["sk", "in_1"]]);
  });

  it("still voids the invoice when the cancel fails, and does not claim it was canceled", async () => {
    const { voided } = answer("incomplete", false);
    const result = await provider.createSubscription(config, gift("bank"));
    assert.equal(result.success, false);
    assert.equal(result.outcomeUnknown, true);
    assert.equal(voided.mock.callCount(), 1);
  });

  for (const [type, status] of [["bank", "active"], ["card", "incomplete"]]) {
    it(`leaves a ${type} gift that is ${status} alone`, async () => {
      const { cancel, voided } = answer(status);
      assert.equal((await provider.createSubscription(config, gift(type))).success, true);
      assert.equal(cancel.mock.callCount() + voided.mock.callCount(), 0);
    });
  }
});
