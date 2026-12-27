import assert from "node:assert/strict";
import crypto from "crypto";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import type { GatewayConfig, GatewayPaymentRequest } from "../IGatewayProvider.js";
import type { Donation } from "../../../../modules/giving/models/index.js";
import { assertCalledWith, assertCalledWithMatching, assertObjectContains } from "../../../../__tests__/assertHelpers.js";

mock.module("../../../modules/index.js", { exports: { getMembershipModuleGateway: () => ({ loadChurch: async () => ({ timeZone: "America/Chicago" }) }) } });
mock.module("../../Environment.js", { exports: { Environment: { membershipApi: "http://test" } } });
// Axios is read at call time, so beforeEach can swap in fresh mocks (mockReset).
type AnyFn = (...args: any[]) => any; // eslint-disable-line @typescript-eslint/no-explicit-any
const axiosMock = { request: mock.fn<AnyFn>(), get: mock.fn<AnyFn>() };
mock.module("axios", { exports: { default: axiosMock } });

const { PaystackGatewayProvider } = await import("../PaystackGatewayProvider.js");

// jest.restoreAllMocks() for the spies only: mock.restoreAll() would also undo this file's mock.module registrations.
const spies: { mock: { restore(): void } }[] = [];
const spy = <T extends { mock: { restore(): void } }>(m: T) => { spies.push(m); return m; };
const restoreSpies = () => { for (const s of spies.splice(0)) s.mock.restore(); };
const ok = (data: unknown) => ({ data: { status: true, data } });
// toEqual([expect.objectContaining(expected)]): exactly one fund row containing `expected`.
const assertSingleFund = (funds: unknown, expected: object) => {
  assert.ok(Array.isArray(funds));
  assert.equal(funds.length, 1);
  assertObjectContains(funds[0], expected);
};
// toBeCloseTo(expected, 2)
const assertCloseTo = (actual: number, expected: number) => assert.ok(Math.abs(actual - expected) < 0.005, `expected ${actual} to be close to ${expected}`);

describe("PaystackGatewayProvider", () => {
  const provider = new PaystackGatewayProvider();
  const config = { churchId: "CHU1", gatewayId: "GAT1", privateKey: "sk_test_secret", publicKey: "pk_test", webhookKey: "", settings: {} } as GatewayConfig;

  beforeEach(() => {
    axiosMock.request = mock.fn<AnyFn>();
    axiosMock.get = mock.fn<AnyFn>();
    spy(mock.method(console, "error", () => {}));
  });
  afterEach(() => restoreSpies());

  describe("verifyWebhookSignature", () => {
    const body = { event: "charge.success", data: { id: 123, reference: "ref_1", amount: 5000 } };
    const sign = (raw: string, key = "sk_test_secret") => crypto.createHmac("sha512", key).update(raw).digest("hex");

    it("accepts a body signed with the secret key and keys the event on the reference", async () => {
      const raw = JSON.stringify(body);
      const result = await provider.verifyWebhookSignature(config, { "x-paystack-signature": sign(raw) }, body);
      assert.equal(result.success, true);
      assert.equal(result.eventType, "charge.success");
      assert.equal(result.eventData.id, "ref_1");
      assert.equal(result.eventId, "charge.success:123");
    });

    it("rejects a wrong signature and a missing one", async () => {
      const raw = JSON.stringify(body);
      assert.equal((await provider.verifyWebhookSignature(config, { "x-paystack-signature": sign(raw, "other") }, body)).success, false);
      assert.equal((await provider.verifyWebhookSignature(config, {}, body)).success, false);
    });

    it("keys subscription events on subscription_code", async () => {
      const sub = { event: "subscription.disable", data: { id: 9, subscription_code: "SUB_1" } };
      const result = await provider.verifyWebhookSignature(config, { "x-paystack-signature": sign(JSON.stringify(sub)) }, sub);
      assert.equal(result.eventData.id, "SUB_1");
      assert.equal(provider.classifyWebhookEvent(result.eventType!).action, "cancel-subscription");
    });

    it("keys refund events on the payment and tells two refunds of it apart", async () => {
      const refund = (reference: string) => ({ event: "refund.processed", data: { status: "processed", transaction_reference: "ref_1", refund_reference: reference, amount: "5000", currency: "ZAR" } });
      const verify = (b: object) => provider.verifyWebhookSignature(config, { "x-paystack-signature": sign(JSON.stringify(b)) }, b as never);
      const result = await verify(refund("RF1"));
      assert.equal(result.eventData.id, "ref_1");
      assert.equal(result.eventId, "refund.processed:RF1");
      assert.equal((await verify(refund("RF2"))).eventId, "refund.processed:RF2");
      assert.deepEqual(provider.classifyWebhookEvent(result.eventType!), { action: "donation", status: "refunded" });
      assert.deepEqual(provider.getRefund(result.eventData as never), { id: "RF1", amount: 50 });
      assert.equal(provider.classifyWebhookEvent("refund.pending").action, "ignore");
      assert.equal(provider.classifyWebhookEvent("refund.failed").action, "ignore");
    });
  });

  describe("processCharge", () => {
    it("verifies the popup reference and reports success", async () => {
      axiosMock.request.mock.mockImplementation(async () => ok({ status: "success", reference: "ref_1", amount: 1000, authorization: { channel: "card" } }));
      const result = await provider.processCharge(config, { id: "ref_1", amount: 10, saveCard: true });
      assert.equal(result.success, true);
      assert.equal(result.transactionId, "ref_1");
      assert.equal(result.data.saveCard, true);
      const call = axiosMock.request.mock.calls[0].arguments[0];
      assert.equal(call.url, "https://api.paystack.co/transaction/verify/ref_1");
      assert.equal(call.headers.Authorization, "Bearer sk_test_secret");
    });

    it("fails when the transaction did not succeed", async () => {
      axiosMock.request.mock.mockImplementation(async () => ok({ status: "abandoned", gateway_response: "Abandoned" }));
      const result = await provider.processCharge(config, { id: "ref_2", amount: 10 });
      assert.equal(result.success, false);
      assert.equal(result.data.error, "Abandoned");
    });

    it("rejects a reference whose paid amount or currency differs from the donation", async () => {
      axiosMock.request.mock.mockImplementation(async () => ok({ status: "success", reference: "ref_4", amount: 100, currency: "NGN" }));
      const cheap = await provider.processCharge(config, { id: "ref_4", amount: 10000, currency: "ngn" });
      assert.equal(cheap.success, false);
      assert.match(cheap.data.error, /amount/);
      axiosMock.request.mock.mockImplementation(async () => ok({ status: "success", reference: "ref_5", amount: 1000, currency: "NGN" }));
      const wrongCurrency = await provider.processCharge(config, { id: "ref_5", amount: 10, currency: "usd" });
      assert.equal(wrongCurrency.success, false);
    });

    it("flags a reference that is already recorded so it isn't logged twice", async () => {
      const repos = { donation: { loadByTransactionId: mock.fn(async (_c: string, _t: string) => ({ id: "DON1" })) } };
      const data: GatewayPaymentRequest = { id: "ref_6", amount: 10 };
      await provider.prepareCharge(config, data, repos);
      assertCalledWith(repos.donation.loadByTransactionId, "CHU1", "ref_6");
      axiosMock.request.mock.mockImplementation(async () => ok({ status: "success", reference: "ref_6", amount: 1000 }));
      const result = await provider.processCharge(config, data);
      assert.equal(result.data.alreadyRecorded, true);
    });

    it("charges a saved authorization in subunits", async () => {
      axiosMock.request.mock.mockImplementation(async () => ok({ status: "success", reference: "ref_3" }));
      const data: GatewayPaymentRequest = { id: "AUTH_abc", amount: 12.5, currency: "ghs", person: { email: "a@b.com" } };
      await provider.prepareCharge(config, data, {});
      assert.equal(data.paymentMethodId, "AUTH_abc");
      await provider.processCharge(config, data);
      const call = axiosMock.request.mock.calls[0].arguments[0];
      assert.ok(call.url.includes("/transaction/charge_authorization"));
      assert.equal(call.data.amount, 1250);
      assert.equal(call.data.currency, "GHS");
      assert.equal(call.data.authorization_code, "AUTH_abc");
    });
  });

  describe("createSubscription", () => {
    it("verifies the first gift, creates a plan and schedules the next charge", async () => {
      axiosMock.request.mock.mockImplementationOnce(async () => ok({ status: "success", reference: "ref_1", amount: 2000, authorization: { authorization_code: "AUTH_1", reusable: true }, customer: { customer_code: "CUS_1" } }), 0);
      axiosMock.request.mock.mockImplementationOnce(async () => ok({ plan_code: "PLN_1" }), 1);
      axiosMock.request.mock.mockImplementationOnce(async () => ok({ subscription_code: "SUB_1", status: "active" }), 2);
      const result = await provider.createSubscription(config, { id: "ref_1", amount: 20, currency: "ngn", interval: { interval: "month", interval_count: 1 }, billing_cycle_anchor: Date.now() });
      assert.equal(result.success, true);
      assert.equal(result.subscriptionId, "SUB_1");
      assert.equal(result.data.customerId, "CUS_1");
      const plan = axiosMock.request.mock.calls[1].arguments[0].data;
      assertObjectContains(plan, { amount: 2000, interval: "monthly", currency: "NGN" });
      const sub = axiosMock.request.mock.calls[2].arguments[0].data;
      assertObjectContains(sub, { customer: "CUS_1", plan: "PLN_1", authorization: "AUTH_1" });
      assert.ok(new Date(sub.start_date).getTime() > Date.now() + 20 * 86400000);
    });

    it("charges a saved authorization for the first gift before scheduling", async () => {
      axiosMock.request.mock.mockImplementationOnce(async () => ok({ status: "success", reference: "charge_1", authorization: { authorization_code: "AUTH_1" } }), 0);
      axiosMock.request.mock.mockImplementationOnce(async () => ok({ plan_code: "PLN_1" }), 1);
      axiosMock.request.mock.mockImplementationOnce(async () => ok({ subscription_code: "SUB_1" }), 2);
      const result = await provider.createSubscription(config, { paymentMethodId: "AUTH_1", customerId: "CUS_1", email: "a@b.com", amount: 5, currency: "ghs", interval: { interval: "week", interval_count: 1 } });
      assert.equal(result.success, true);
      assert.ok(axiosMock.request.mock.calls[0].arguments[0].url.includes("/transaction/charge_authorization"));
      assertObjectContains(axiosMock.request.mock.calls[0].arguments[0].data, { authorization_code: "AUTH_1", amount: 500, currency: "GHS" });
      assert.equal(result.data.initialTx.reference, "charge_1");
    });

    it("refuses non-reusable (mobile money) authorizations", async () => {
      axiosMock.request.mock.mockImplementationOnce(async () => ok({ status: "success", reference: "ref_1", amount: 2000, authorization: { authorization_code: "AUTH_1", reusable: false, channel: "mobile_money" }, customer: { customer_code: "CUS_1" } }), 0);
      const result = await provider.createSubscription(config, { id: "ref_1", amount: 20, interval: { interval: "month", interval_count: 1 } });
      assert.equal(result.success, false);
      assert.match(result.data.error, /cannot be reused/);
      assert.equal(axiosMock.request.mock.callCount(), 1);
    });

    it("rejects intervals Paystack has no plan for", async () => {
      axiosMock.request.mock.mockImplementationOnce(async () => ok({ status: "success", reference: "ref_1", amount: 2000, authorization: { authorization_code: "AUTH_1", reusable: true }, customer: { customer_code: "CUS_1" } }), 0);
      const result = await provider.createSubscription(config, { id: "ref_1", amount: 20, interval: { interval: "week", interval_count: 2 } });
      assert.equal(result.success, false);
      assert.match(result.data.error, /2 week/);
    });
  });

  describe("logDonation", () => {
    const repos = () => ({
      donationBatch: { getOrCreateCurrent: mock.fn(async () => ({ id: "BAT1" })) },
      donation: { saveOnce: mock.fn(async (d: Donation, _funds?: unknown) => ({ ...d, id: "DON1" })) },
      fundDonation: { save: mock.fn() },
      customer: { load: mock.fn(async () => ({ personId: "PER_CUS" })), save: mock.fn() },
      gatewayPaymentMethod: { loadByExternalId: mock.fn(async () => null), save: mock.fn() },
      subscription: { loadByCustomerId: mock.fn(async (): Promise<unknown[]> => []) },
      subscriptionFunds: { loadBySubscriptionId: mock.fn<AnyFn>() },
      fund: { getOrCreateGeneral: mock.fn(async () => ({ id: "FUN_GEN" })), load: mock.fn(async (_c: string, id: string) => (id.startsWith("FUN") ? { id } : null)) }
    });

    it("allocates a fund-less renewal to the subscription's funds, else the General Fund", async () => {
      const r = repos();
      r.subscription.loadByCustomerId.mock.mockImplementation(async () => [{ id: "SUB_1" }]);
      r.subscriptionFunds.loadBySubscriptionId.mock.mockImplementation(async () => [{ fundId: "FUN_SUB", amount: 15 }]);
      await provider.logDonation(config, "CHU1", { reference: "r1", amount: 1500, customer: { customer_code: "CUS_1" }, authorization: { channel: "card" } }, r);
      assertSingleFund(r.donation.saveOnce.mock.calls[0].arguments[1], { fundId: "FUN_SUB", amount: 15 });

      const r2 = repos();
      await provider.logDonation(config, "CHU1", { reference: "r2", amount: 1500, customer: { customer_code: "CUS_1" }, authorization: { channel: "card" } }, r2);
      assertSingleFund(r2.donation.saveOnce.mock.calls[0].arguments[1], { fundId: "FUN_GEN", amount: 15 });
    });

    it("logs a charge-path gift in major units with its funds and saves a reusable card", async () => {
      const r = repos();
      await provider.logDonation(config, "CHU1", {
        reference: "ref_1",
        amount: 25,
        person: { id: "PER1" },
        funds: [{ id: "FUN1", amount: 25 }],
        saveCard: true,
        customer: { customer_code: "CUS_1" },
        authorization: { authorization_code: "AUTH_1", reusable: true, channel: "card", brand: "visa", last4: "4081" }
      }, r);
      assertObjectContains(r.donation.saveOnce.mock.calls[0].arguments[0], { amount: 25, personId: "PER1", transactionId: "ref_1", method: "Card", methodDetails: "VISA ****4081" });
      assertSingleFund(r.donation.saveOnce.mock.calls[0].arguments[1], { fundId: "FUN1", amount: 25 });
      assertCalledWithMatching(r.gatewayPaymentMethod.save, { externalId: "AUTH_1", customerId: "CUS_1" });
    });

    it("logs a webhook gift from subunits, resolves the person via the customer and labels mobile money", async () => {
      const r = repos();
      await provider.logDonation(config, "CHU1", {
        reference: "ref_2",
        amount: 150000,
        customer: { customer_code: "CUS_1" },
        channel: "mobile_money",
        authorization: { channel: "mobile_money", bank: "MTN", last4: "1234", reusable: false, authorization_code: "AUTH_2" },
        saveCard: true,
        metadata: { funds: [{ id: "FUN2", amount: 1500 }] }
      }, r);
      assertObjectContains(r.donation.saveOnce.mock.calls[0].arguments[0], { amount: 1500, personId: "PER_CUS", method: "Mobile Money", methodDetails: "MTN ****1234" });
      assert.equal(r.gatewayPaymentMethod.save.mock.callCount(), 0);
    });

    it("puts a webhook gift in the General Fund when its split names another church's fund or exceeds the payment", async () => {
      for (const funds of [[{ id: "OTHER", amount: 1500 }], [{ id: "FUN2", amount: 9000 }], [{ id: "FUN2", amount: -5 }]]) {
        const r = repos();
        await provider.logDonation(config, "CHU1", { reference: "ref_4", amount: 150000, authorization: { channel: "card" }, metadata: { funds } }, r);
        assertSingleFund(r.donation.saveOnce.mock.calls[0].arguments[1], { fundId: "FUN_GEN", amount: 1500 });
      }
    });

    it("stores the donor's note as the memo and keeps the Paystack reference in internal notes", async () => {
      const r = repos();
      await provider.logDonation(config, "CHU1", { reference: "ref_3", amount: 25, person: { id: "PER1" }, notes: "Youth trip", funds: [{ id: "FUN1", amount: 25 }], authorization: { channel: "card" } }, r);
      assertObjectContains(r.donation.saveOnce.mock.calls[0].arguments[0], { memo: "Youth trip", notes: "Paystack ref: ref_3" });
    });

    it("saves the payment's currency on charge and webhook gifts", async () => {
      for (const extra of [{ amount: 25, person: { id: "PER1" }, funds: [{ id: "FUN1", amount: 25 }] }, { amount: 2500 }]) {
        const r = repos();
        await provider.logDonation(config, "CHU1", { reference: "ref_5", currency: "GHS", authorization: { channel: "card" }, ...extra }, r);
        assert.equal(r.donation.saveOnce.mock.calls[0].arguments[0].currency, "ghs");
      }
    });

    it("leaves an anonymous gift unlinked even when the gateway customer maps to a person", async () => {
      const r = repos();
      await provider.logDonation(config, "CHU1", {
        reference: "ref_3",
        amount: 25,
        anonymous: true,
        person: { id: "", email: "donor@example.com", name: "" },
        funds: [{ id: "FUN1", amount: 25 }],
        customer: { customer_code: "CUS_1" },
        authorization: { channel: "card", brand: "visa", last4: "4081" }
      }, r);
      assert.equal(r.donation.saveOnce.mock.calls[0].arguments[0].personId, undefined);
      assertSingleFund(r.donation.saveOnce.mock.calls[0].arguments[1], { fundId: "FUN1", amount: 25 });
    });
  });

  describe("calculateFees", () => {
    it("uses per-currency defaults with the NGN cap and waiver", async () => {
      assertCloseTo(await provider.calculateFees(100, "", "GHS"), 1.99);
      assert.equal(await provider.calculateFees(1000, "", "NGN"), 0 + Math.round(((1000) / 0.985 - 1000) * 100) / 100);
      assert.equal(await provider.calculateFees(1000000, "", "NGN"), 2000);
    });

    it("prefers the church's card overrides", async () => {
      axiosMock.get.mock.mockImplementation(async () => ({ data: { transFeeCC: "2", flatRateCC: "0.5" } }));
      assertCloseTo(await provider.calculateFees(100, "CHU1", "GHS"), 2.55);
    });
  });
});
