import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type { Donation, PaymentDetails } from "../../../modules/giving/models/index.js";
import type { StripeEventObject } from "../gateways/IGatewayProvider.js";

type AnyFn = (...args: any[]) => any; // eslint-disable-line @typescript-eslint/no-explicit-any
type Mock = ReturnType<typeof mock.fn<AnyFn>>;

// Mock the stripe constructor so we can inspect the exact arguments StripeHelper passes to Stripe.
const Stripe = mock.fn<AnyFn>();
mock.module("../../modules/index.js", { exports: { getMembershipModuleGateway: () => ({ loadChurch: async () => ({ timeZone: "America/Chicago" }) }) } });
mock.module("stripe", { exports: { default: Stripe } });

const { StripeHelper } = await import("../StripeHelper.js");

type MockStripe = {
  subscriptions: { create: Mock };
  paymentIntents: { create: Mock };
  charges: { create: Mock };
};

const buildMockStripe = (): MockStripe => ({
  subscriptions: { create: mock.fn<AnyFn>(async () => ({ id: "sub_test" })) },
  paymentIntents: { create: mock.fn<AnyFn>(async () => ({ id: "pi_test", status: "succeeded" })) },
  charges: { create: mock.fn<AnyFn>(async () => ({ id: "ch_test" })) }
});

describe("StripeHelper currency handling", () => {
  let mockStripe: MockStripe;

  beforeEach(() => {
    mockStripe = buildMockStripe();
    Stripe.mock.mockImplementation(function () { return mockStripe; });
  });

  describe("createSubscription", () => {
    const baseDonation = {
      customer: "cus_test",
      metadata: { funds: "[]" },
      productId: "prod_test",
      interval: { interval: "month", interval_count: 1 },
      amount: 100,
      payment_method_id: "pm_test",
      type: "card"
    };

    it("uses USD by default and converts amount to cents", async () => {
      await StripeHelper.createSubscription("sk_test", baseDonation);

      const args = mockStripe.subscriptions.create.mock.calls[0].arguments[0];
      assert.equal(args.items[0].price_data.currency, "usd");
      assert.equal(args.items[0].price_data.unit_amount, 10000);
    });

    it("passes through GBP currency lowercased and converts amount to pence", async () => {
      await StripeHelper.createSubscription("sk_test", { ...baseDonation, currency: "GBP" });

      const args = mockStripe.subscriptions.create.mock.calls[0].arguments[0];
      assert.equal(args.items[0].price_data.currency, "gbp");
      assert.equal(args.items[0].price_data.unit_amount, 10000);
    });

    it("does not multiply by 100 for zero-decimal currencies (JPY)", async () => {
      await StripeHelper.createSubscription("sk_test", { ...baseDonation, amount: 1500, currency: "JPY" });

      const args = mockStripe.subscriptions.create.mock.calls[0].arguments[0];
      assert.equal(args.items[0].price_data.currency, "jpy");
      assert.equal(args.items[0].price_data.unit_amount, 1500);
    });

    it("attaches the supplied product id and customer", async () => {
      await StripeHelper.createSubscription("sk_test", { ...baseDonation, currency: "GBP" });

      const args = mockStripe.subscriptions.create.mock.calls[0].arguments[0];
      assert.equal(args.customer, "cus_test");
      assert.equal(args.items[0].price_data.product, "prod_test");
      assert.equal(args.default_payment_method, "pm_test");
    });
  });

  describe("donate (one-time charge)", () => {
    const basePayment: PaymentDetails = {
      amount: 25,
      currency: "usd",
      customer: "cus_test",
      payment_method: "pm_test"
    };

    it("converts USD amounts to cents", async () => {
      await StripeHelper.donate("sk_test", { ...basePayment });
      const args = mockStripe.paymentIntents.create.mock.calls[0].arguments[0];
      assert.equal(args.currency, "usd");
      assert.equal(args.amount, 2500);
    });

    it("converts GBP amounts to pence", async () => {
      await StripeHelper.donate("sk_test", { ...basePayment, currency: "gbp" });
      const args = mockStripe.paymentIntents.create.mock.calls[0].arguments[0];
      assert.equal(args.currency, "gbp");
      assert.equal(args.amount, 2500);
    });

    it("leaves JPY amounts as whole units", async () => {
      await StripeHelper.donate("sk_test", { ...basePayment, amount: 2500, currency: "jpy" });
      const args = mockStripe.paymentIntents.create.mock.calls[0].arguments[0];
      assert.equal(args.currency, "jpy");
      assert.equal(args.amount, 2500);
    });

    it("leaves other zero-decimal currencies (KRW) as whole units", async () => {
      await StripeHelper.donate("sk_test", { ...basePayment, amount: 50000, currency: "krw" });
      const args = mockStripe.paymentIntents.create.mock.calls[0].arguments[0];
      assert.equal(args.amount, 50000);
    });
  });

  describe("logDonation", () => {
    const buildRepos = () => {
      const savedDonations: Donation[] = [];
      return {
        savedDonations,
        repos: {
          customer: { load: mock.fn(async () => ({ personId: "PER1" })) },
          donationBatch: { getOrCreateCurrent: mock.fn(async () => ({ id: "BAT1" })) },
          fund: { getOrCreateGeneral: mock.fn(async () => ({ id: "FUN1" })) },
          donation: {
            saveOnce: mock.fn((d: Donation) => {
              const saved = { ...d, id: "DON1" };
              savedDonations.push(saved);
              return Promise.resolve(saved);
            })
          },
          fundDonation: { save: mock.fn(async () => ({})) }
        }
      };
    };

    const stripeChargeEvent = (currency: string, amountCents: number) => ({
      id: "ch_test",
      amount: amountCents,
      currency,
      customer: "cus_test",
      created: 1700000000,
      metadata: { funds: JSON.stringify([{ id: "FUN1", amount: amountCents / 100 }]) },
      payment_method_details: { type: "card", card: { last4: "4242" } }
    });

    it("saves the currency from a USD charge event and converts cents back to dollars", async () => {
      const { savedDonations, repos } = buildRepos();
      await StripeHelper.logDonation("sk_test", "CHU1", stripeChargeEvent("usd", 2500), repos);

      assert.equal(savedDonations.length, 1);
      assert.equal(savedDonations[0].currency, "usd");
      assert.equal(savedDonations[0].amount, 25);
    });

    it("saves the currency from a GBP charge event", async () => {
      const { savedDonations, repos } = buildRepos();
      await StripeHelper.logDonation("sk_test", "CHU1", stripeChargeEvent("gbp", 5000), repos);

      assert.equal(savedDonations[0].currency, "gbp");
      assert.equal(savedDonations[0].amount, 50);
    });

    it("does not divide by 100 for zero-decimal currencies (JPY)", async () => {
      const { savedDonations, repos } = buildRepos();
      await StripeHelper.logDonation("sk_test", "CHU1", stripeChargeEvent("jpy", 2500), repos);

      assert.equal(savedDonations[0].currency, "jpy");
      assert.equal(savedDonations[0].amount, 2500);
    });

    it("stores the donor memo from charge metadata in memo, not notes", async () => {
      const { savedDonations, repos } = buildRepos();
      const event: StripeEventObject = stripeChargeEvent("usd", 2500);
      event.metadata.memo = "Youth trip";
      await StripeHelper.logDonation("sk_test", "CHU1", event, repos);

      assert.equal(savedDonations[0].memo, "Youth trip");
      assert.equal(savedDonations[0].notes, undefined);
    });

    it("treats legacy metadata.notes from older subscriptions as the donor memo", async () => {
      const { savedDonations, repos } = buildRepos();
      const event: StripeEventObject = stripeChargeEvent("usd", 2500);
      event.metadata.notes = "Benevolence";
      await StripeHelper.logDonation("sk_test", "CHU1", event, repos);

      assert.equal(savedDonations[0].memo, "Benevolence");
      assert.equal(savedDonations[0].notes, undefined);
    });
  });
});
