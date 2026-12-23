import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import type { GatewayConfig } from "../IGatewayProvider.js";
import type { Donation, FundDonation } from "../../../../modules/giving/models/index.js";

mock.module("../../../modules/index.js", { exports: { getMembershipModuleGateway: () => ({ loadChurch: async () => ({ timeZone: "America/Chicago" }) }) } });
mock.module("../../Environment.js", { exports: { Environment: { membershipApi: "http://test", apiEnv: "dev" } } });

const { PayPalHelper } = await import("../../PayPalHelper.js");
const { PayPalGatewayProvider } = await import("../PayPalGatewayProvider.js");

// jest.restoreAllMocks() for the spies only: mock.restoreAll() would also undo this file's mock.module registrations.
const spies: { mock: { restore(): void } }[] = [];
const spy = <T extends { mock: { restore(): void } }>(m: T) => { spies.push(m); return m; };
const restoreSpies = () => { for (const s of spies.splice(0)) s.mock.restore(); };

describe("PayPalGatewayProvider", () => {
  const provider = new PayPalGatewayProvider();
  const config = { churchId: "CHU1", gatewayId: "GAT1", privateKey: "secret", publicKey: "client", webhookKey: "", settings: {} } as GatewayConfig;

  afterEach(() => restoreSpies());

  describe("refund events", () => {
    // Trimmed from PayPal's v2 refund example: only the "up" link names the capture.
    const body = {
      id: "WH-1",
      event_type: "PAYMENT.CAPTURE.REFUNDED",
      resource: {
        id: "1JU08902781691411",
        status: "COMPLETED",
        amount: { value: "10.99", currency_code: "USD" },
        seller_payable_breakdown: { total_refunded_amount: { value: "20.98", currency_code: "USD" } },
        links: [
          { rel: "self", href: "https://api-m.paypal.com/v2/payments/refunds/1JU08902781691411" },
          { rel: "up", href: "https://api-m.paypal.com/v2/payments/captures/2GG279541U471931P" }
        ]
      }
    };

    it("find the gift by its capture and carry the total refunded so far", async () => {
      spy(mock.method(PayPalHelper, "verifySignature", async () => undefined));
      const result = await provider.verifyWebhookSignature(config, {}, structuredClone(body));
      assert.equal(result.eventData.charge, "2GG279541U471931P");
      assert.deepEqual(provider.classifyWebhookEvent(result.eventType!), { action: "donation", status: "refunded" });
      assert.deepEqual(provider.getRefund(result.eventData as never), { id: "1JU08902781691411", amount: 10.99, total: 20.98 });
    });

    it("are not treated as a full refund when the amount is missing", () => {
      assert.throws(() => provider.getRefund({ id: "R1" }));
    });
  });

  describe("processCharge", () => {
    const captureWith = (status: string) => ({ purchase_units: [{ payments: { captures: [{ id: "CAP1", status, amount: { value: "25.00", currency_code: "USD" } }] } }] });

    it("succeeds only for a completed capture", async () => {
      spy(mock.method(PayPalHelper, "captureOrder", async () => captureWith("COMPLETED")));
      const result = await provider.processCharge(config, { id: "ORDER1", amount: 25 });
      assert.equal(result.success, true);
      assert.equal(result.transactionId, "CAP1");
      assert.equal(result.data.currency, "USD");
    });

    it("fails when the capture amount differs from the requested amount", async () => {
      spy(mock.method(PayPalHelper, "captureOrder", async () => captureWith("COMPLETED")));
      spy(mock.method(console, "error", () => {}));
      const result = await provider.processCharge(config, { id: "ORDER1", amount: 10000 });
      assert.equal(result.success, false);
    });

    for (const status of ["DECLINED", "PENDING", "FAILED"]) {
      it(`fails a ${status} capture`, async () => {
        spy(mock.method(PayPalHelper, "captureOrder", async () => captureWith(status)));
        const result = await provider.processCharge(config, { id: "ORDER1", amount: 25 });
        assert.equal(result.success, false);
      });
    }
  });

  describe("logDonation", () => {
    const makeRepos = () => ({
      customer: { load: mock.fn(async () => null) },
      donationBatch: { getOrCreateCurrent: mock.fn(async () => ({ id: "BAT1" })) },
      donation: { saveOnce: mock.fn(async (d: Donation, _funds?: unknown) => ({ ...d, id: "DON1" })) },
      fundDonation: { save: mock.fn(async (f: FundDonation) => f) },
      fund: { getOrCreateGeneral: mock.fn(async () => ({ id: "GEN" })) }
    });

    it("records the charged amount, transaction id and funds from the synchronous charge path", async () => {
      const repos = makeRepos();
      const capture = { id: "CAP1", status: "COMPLETED", amount: { value: "25.00", currency_code: "USD" }, create_time: "2026-09-01T00:00:00Z" };
      await provider.logDonation(config, "CHU1", { ...capture, amount: 25, person: { id: "PER1" }, funds: [{ id: "F1", amount: 25 }] }, repos);
      const saved = repos.donation.saveOnce.mock.calls[0].arguments[0];
      assert.equal(saved.amount, 25);
      assert.equal(saved.transactionId, "CAP1");
      assert.equal(saved.personId, "PER1");
      assert.deepEqual(repos.donation.saveOnce.mock.calls[0].arguments[1], [{ churchId: "CHU1", fundId: "F1", amount: 25 }]);
      assert.equal(repos.fund.getOrCreateGeneral.mock.callCount(), 0);
    });

    it("stores the donor's note as the memo, not in internal notes", async () => {
      const repos = makeRepos();
      const capture = { id: "CAP2", status: "COMPLETED", amount: { value: "25.00", currency_code: "USD" }, create_time: "2026-09-01T00:00:00Z" };
      await provider.logDonation(config, "CHU1", { ...capture, amount: 25, person: { id: "PER1" }, funds: [{ id: "F1", amount: 25 }], notes: "Youth trip" }, repos);
      const saved = repos.donation.saveOnce.mock.calls[0].arguments[0];
      assert.equal(saved.memo, "Youth trip");
      assert.notEqual(saved.notes, "Youth trip");
    });

    it("reads the amount from a webhook capture and falls back to the General Fund", async () => {
      const repos = makeRepos();
      await provider.logDonation(config, "CHU1", { id: "CAP2", amount: { value: "10.50", currency_code: "USD" }, create_time: "2026-09-01T00:00:00Z" }, repos);
      const saved = repos.donation.saveOnce.mock.calls[0].arguments[0];
      assert.equal(saved.amount, 10.5);
      assert.equal(saved.currency, "usd");
      assert.deepEqual(repos.donation.saveOnce.mock.calls[0].arguments[1], [{ churchId: "CHU1", fundId: "GEN", amount: 10.5 }]);
    });
  });
});
