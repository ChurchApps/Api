import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import { assertCalledWith } from "../../../__tests__/assertHelpers.js";

type AnyFn = (...args: any[]) => any; // eslint-disable-line @typescript-eslint/no-explicit-any
const Stripe = mock.fn<AnyFn>();
mock.module("stripe", { exports: { default: Stripe } });

const { StripeHelper } = await import("../StripeHelper.js");

describe("StripeHelper.getActiveSubscriptionIdsUsingMethod", () => {
  // mockReset: fresh mocks before each test; the Stripe stub reads them at construction time.
  let list = mock.fn<AnyFn>();
  let retrieve = mock.fn<AnyFn>();
  beforeEach(() => {
    list = mock.fn<AnyFn>();
    retrieve = mock.fn<AnyFn>();
    Stripe.mock.mockImplementation(function () { return { subscriptions: { list }, customers: { retrieve } }; });
  });

  const find = () => StripeHelper.getActiveSubscriptionIdsUsingMethod("sk_test", "cus_1", "pm_1");

  it("returns live subscriptions whose default method is the one being deleted", async () => {
    list.mock.mockImplementation(async () => ({
      data: [
        { id: "sub_a", status: "active", default_payment_method: "pm_1" },
        { id: "sub_b", status: "past_due", default_payment_method: { id: "pm_1" } },
        { id: "sub_c", status: "active", default_payment_method: "pm_2" }
      ]
    }));
    assert.deepEqual(await find(), ["sub_a", "sub_b"]);
    assertCalledWith(list, { customer: "cus_1", limit: 100 });
    assert.equal(retrieve.mock.callCount(), 0);
  });

  it("ignores ended subscriptions", async () => {
    list.mock.mockImplementation(async () => ({
      data: [
        { id: "sub_a", status: "canceled", default_payment_method: "pm_1" },
        { id: "sub_b", status: "incomplete_expired", default_payment_method: "pm_1" }
      ]
    }));
    assert.deepEqual(await find(), []);
  });

  it("matches a legacy bank source", async () => {
    list.mock.mockImplementation(async () => ({ data: [{ id: "sub_a", status: "active", default_payment_method: null, default_source: "ba_1" }] }));
    assert.deepEqual(await StripeHelper.getActiveSubscriptionIdsUsingMethod("sk_test", "cus_1", "ba_1"), ["sub_a"]);
  });

  it("falls back to the customer's default method when the subscription has none", async () => {
    list.mock.mockImplementation(async () => ({ data: [{ id: "sub_a", status: "active", default_payment_method: null, default_source: null }] }));
    retrieve.mock.mockImplementation(async () => ({ id: "cus_1", invoice_settings: { default_payment_method: "pm_1" }, default_source: null }));
    assert.deepEqual(await find(), ["sub_a"]);
    retrieve.mock.mockImplementation(async () => ({ id: "cus_1", invoice_settings: { default_payment_method: "pm_2" }, default_source: null }));
    assert.deepEqual(await find(), []);
  });
});
