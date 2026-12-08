import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type { DonationReceiptSummary } from "../../../../shared/modules/GivingModuleGateway.js";
import { assertCalledWith } from "../../../../__tests__/assertHelpers.js";

// Recreated in beforeEach (jest's mockReset); the gateway mock calls through this binding.
let loadDonationSummaryMock = mock.fn();
mock.module("../../../../shared/modules/index.js", { exports: { getGivingModuleGateway: () => ({ loadDonationSummary: (...a: unknown[]) => loadDonationSummaryMock(...a), buildReceiptHtml: (s: DonationReceiptSummary) => ReceiptHelper.oneTimeTable(s.funds, s.amount, s.currency) }) } });
// Mirrors @churchapps/helpers (ESM-only, so Jest cannot load it): Intl formats with the code, then the code is swapped for the symbol.
mock.module("@churchapps/apihelper", { exports: { CurrencyHelper: { formatCurrencyWithLocale: (amount: number, currency: string) => new Intl.NumberFormat("en-US", { style: "currency", currency, currencyDisplay: "code" }).format(amount).replace(currency, ({ USD: "$", GHS: "GH\u20b5" } as Record<string, string>)[currency] || currency) } } });

// The real ReceiptHelper (jest.requireActual), loaded once the other mocks are registered; buildReceiptHtml above reads it lazily.
// eslint-disable-next-line import/no-restricted-paths -- as jest.requireActual did, the test renders the giving module's real receipt table
const { ReceiptHelper } = await import("../../../giving/helpers/ReceiptHelper.js");
const { DonationMergeHelper } = await import("../DonationMergeHelper.js");

const event = { type: "donation.created", donationId: "d1" };
const summary = {
  amount: 75,
  currency: "usd",
  donationDate: "2026-11-08",
  method: "Check",
  funds: [{ name: "General Fund", amount: 50 }, { name: "Missions <Intl>", amount: 25 }]
};

describe("DonationMergeHelper.extras", () => {
  beforeEach(() => { loadDonationSummaryMock = mock.fn(); });

  it("is empty when the card was not started by a donation", async () => {
    assert.deepEqual(await DonationMergeHelper.extras("c1", undefined, "html"), {});
    assert.deepEqual(await DonationMergeHelper.extras("c1", { type: "person.created" }, "text"), {});
    assert.equal(loadDonationSummaryMock.mock.callCount(), 0);
  });

  it("formats the amount, date and funds, and renders an HTML receipt table", async () => {
    loadDonationSummaryMock.mock.mockImplementation(async () => summary);
    const extras = await DonationMergeHelper.extras("c1", event, "html");
    assertCalledWith(loadDonationSummaryMock, "c1", "d1");
    assert.equal(extras.amount, "$\u00a075.00");
    assert.equal(extras.giftDate, "Nov 8, 2026");
    assert.equal(extras.fund, "General Fund, Missions <Intl>");
    assert.ok(extras.receipt.includes("<table"));
    assert.ok(extras.receipt.includes("Missions &lt;Intl&gt;"));
    assert.ok(extras.receipt.includes("$\u00a050.00"));
    assert.ok(extras.receipt.includes("Check"));
  });

  it("uses a one-line receipt in a text", async () => {
    loadDonationSummaryMock.mock.mockImplementation(async () => ({ ...summary, amount: 50, funds: [{ name: "General Fund", amount: 50 }] }));
    const extras = await DonationMergeHelper.extras("c1", event, "text");
    assert.equal(extras.receipt, "$ 50.00 to General Fund on Nov 8, 2026");
  });

  it("keeps a text's gift fields inside the SMS alphabet", async () => {
    loadDonationSummaryMock.mock.mockImplementation(async () => ({ ...summary, amount: 50, currency: "ghs", funds: [{ name: "General Fund", amount: 50 }] }));
    const text = await DonationMergeHelper.extras("c1", event, "text");
    assert.equal(text.amount, "GHS 50.00");
    assert.equal(text.receipt, "GHS 50.00 to General Fund on Nov 8, 2026");
    const html = await DonationMergeHelper.extras("c1", event, "html");
    assert.equal(html.amount, "GH\u20b5\u00a050.00");
  });

  it("never throws, so the message still sends", async () => {
    loadDonationSummaryMock.mock.mockImplementation(async () => { throw new Error("db down"); });
    mock.method(console, "error", () => undefined);
    assert.deepEqual(await DonationMergeHelper.extras("c1", event, "html"), {});
  });
});
