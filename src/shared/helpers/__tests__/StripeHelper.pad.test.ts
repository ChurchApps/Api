import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import { assertCalledWith } from "../../../__tests__/assertHelpers.js";

type AnyFn = (...args: any[]) => any; // eslint-disable-line @typescript-eslint/no-explicit-any
const Stripe = mock.fn<AnyFn>();
mock.module("stripe", { exports: { default: Stripe } });

const { StripeHelper } = await import("../StripeHelper.js");

describe("StripeHelper Canadian PAD (acss_debit)", () => {
  const create = mock.fn<AnyFn>(async () => ({ id: "seti_test" }));
  beforeEach(() => {
    create.mock.resetCalls();
    Stripe.mock.mockImplementation(function () { return { setupIntents: { create } }; });
  });

  it("maps cad to acss_debit and everything else to us_bank_account", () => {
    assert.equal(StripeHelper.bankMethodType("cad"), "acss_debit");
    assert.equal(StripeHelper.bankMethodType("CAD"), "acss_debit");
    assert.equal(StripeHelper.bankMethodType("usd"), "us_bank_account");
    assert.equal(StripeHelper.bankMethodType(undefined), "us_bank_account");
  });

  it("creates an acss_debit SetupIntent whose mandate is default for invoices/subscriptions", async () => {
    await StripeHelper.createACHSetupIntent("sk_test", "cus_1", "cad");
    const params = create.mock.calls[0].arguments[0];
    assert.deepEqual(params.payment_method_types, ["acss_debit"]);
    assert.deepEqual(params.payment_method_options.acss_debit.mandate_options.default_for, ["invoice", "subscription"]);
    assert.equal(params.payment_method_options.acss_debit.currency, "cad");
  });

  it("finds the mandate from the customer's succeeded SetupIntent", async () => {
    const list = mock.fn(async (_params: unknown) => ({ data: [{ status: "canceled", mandate: "mandate_old" }, { status: "succeeded", mandate: "mandate_1" }] }));
    Stripe.mock.mockImplementation(function () { return { setupIntents: { create, list } }; });
    assert.equal(await StripeHelper.findAcssMandate("sk_test", "cus_1", "pm_1"), "mandate_1");
    assertCalledWith(list, { customer: "cus_1", payment_method: "pm_1", limit: 10 });
  });

  it("keeps the Financial Connections us_bank_account SetupIntent for usd", async () => {
    await StripeHelper.createACHSetupIntent("sk_test", "cus_1", "usd");
    assert.deepEqual(create.mock.calls[0].arguments[0].payment_method_types, ["us_bank_account"]);
  });

  it("restricts guest setups to instant verification so microdeposits can't strand the gift", async () => {
    await StripeHelper.createACHSetupIntent("sk_test", "cus_1", "usd", true);
    assert.equal(create.mock.calls[0].arguments[0].payment_method_options.us_bank_account.verification_method, "instant");
    await StripeHelper.createACHSetupIntent("sk_test", "cus_1", "usd");
    assert.equal(create.mock.calls[1].arguments[0].payment_method_options.us_bank_account.verification_method, undefined);
  });
});
