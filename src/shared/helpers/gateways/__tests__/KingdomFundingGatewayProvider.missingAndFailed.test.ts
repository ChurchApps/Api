import assert from "node:assert/strict";
import crypto from "crypto";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import type { GatewayConfig, ReplayEvent } from "../IGatewayProvider.js";
import type { Donation, EventLog } from "../../../../modules/giving/models/index.js";
import { assertObjectContains } from "../../../../__tests__/assertHelpers.js";

// Stub Environment and axios for unit isolation; NMI responses below are recorded shapes from docs.nmi.com.
mock.module("../../../modules/index.js", { exports: { getMembershipModuleGateway: () => ({ loadChurch: async () => ({ timeZone: "America/Chicago" }) }) } });
mock.module("../../Environment.js", { exports: { Environment: { membershipApi: "http://test" } } });
const axiosMock = { post: mock.fn(), get: mock.fn() };
mock.module("axios", { exports: { default: axiosMock } });

const { KingdomFundingGatewayProvider } = await import("../KingdomFundingGatewayProvider.js");

// jest.restoreAllMocks() for the spies only: mock.restoreAll() would also undo this file's mock.module registrations.
const spies: { mock: { restore(): void } }[] = [];
const spy = <T extends { mock: { restore(): void } }>(m: T) => { spies.push(m); return m; };
const restoreSpies = () => { for (const s of spies.splice(0)) s.mock.restore(); };

const bodyParams = (call: { arguments: unknown[] }): URLSearchParams => new URLSearchParams(call.arguments[1] as string);

// One Query API transaction record (report for action_type=sale).
const txnXml = (id: string, amount: string, date: string, extra = "") => `<transaction>
  <transaction_id>${id}</transaction_id>
  <transaction_type>cc</transaction_type>
  <condition>pendingsettlement</condition>
  <cc_number>4xxxxxxxxxxx1111</cc_number>
  <cc_type>visa</cc_type>
  ${extra}
  <action>
    <amount>${amount}</amount>
    <action_type>sale</action_type>
    <date>${date}</date>
    <success>1</success>
    <source>api</source>
    <response_text>SUCCESS</response_text>
  </action>
</transaction>`;
const report = (...txns: string[]) => `<?xml version="1.0" encoding="UTF-8"?>\n<nm_response>\n${txns.join("\n")}\n</nm_response>`;

describe("KingdomFundingGatewayProvider import missing gifts (NMI Query API)", () => {
  const provider = new KingdomFundingGatewayProvider();
  const config = { privateKey: "sk_key", churchId: "CHU1", settings: {} } as GatewayConfig;
  const start = Math.floor(Date.UTC(2026, 11, 1) / 1000);
  const end = Math.floor(Date.UTC(2026, 11, 8) / 1000);

  beforeEach(() => {
    axiosMock.post = mock.fn();
    spy(mock.method(console, "error", () => {}));
  });
  afterEach(() => restoreSpies());

  it("lists sales in the range as replay events", async () => {
    axiosMock.post.mock.mockImplementation(async () => ({
      data: report(
        txnXml("9001", "50.00", "20261205143000", "<customer_vault_id>vault-1</customer_vault_id>"),
        txnXml("9002", "12.34", "20261206090000")
      )
    }));
    const events = await provider.listReplayEvents(config, start, end);

    const p = bodyParams(axiosMock.post.mock.calls[0]);
    assert.ok((axiosMock.post.mock.calls[0].arguments[0] as string).includes("query.php"));
    assert.equal(p.get("action_type"), "sale");
    assert.equal(p.get("condition"), "pendingsettlement,complete");
    assert.equal(p.get("start_date"), "20261201000000");
    assert.equal(p.get("end_date"), "20261208000000");

    assert.equal(events.length, 2);
    assert.equal(events[0].id, "9001");
    assert.equal(events[0].amount, 50);
    assert.equal(events[0].customerId, "vault-1");
    assert.equal(events[0].created.toISOString(), "2026-12-05T14:30:00.000Z");
    assert.equal(events[1].id, "9002");
    assert.equal(events[1].amount, 12.34);
    assert.equal(events[1].customerId, "");
    assert.equal(events[0].skipReason, undefined);
  });

  it("pages through results from page 0 (NMI's first page) until a short page", async () => {
    const full = Array.from({ length: 100 }, (_, i) => txnXml(String(1000 + i), "5.00", "20261202100000"));
    // Answer only the page asked for, like NMI: page 0 is the first 100, page 1 the rest, later pages are empty.
    axiosMock.post.mock.mockImplementation(async (_url: string, body: string) => {
      const page = new URLSearchParams(body).get("page_number");
      return { data: page === "0" ? report(...full) : page === "1" ? report(txnXml("2000", "7.00", "20261203100000")) : report() };
    });
    const events = await provider.listReplayEvents(config, start, end);
    assert.equal(axiosMock.post.mock.callCount(), 2);
    assert.equal(bodyParams(axiosMock.post.mock.calls[0]).get("page_number"), "0");
    assert.equal(bodyParams(axiosMock.post.mock.calls[1]).get("page_number"), "1");
    assert.equal(events.length, 101);
  });

  it("finds a church's gifts when it has fewer than one page of them", async () => {
    const gifts = report(txnXml("9010", "22.91", "20261205100000"), txnXml("9011", "546.00", "20261207100000"));
    axiosMock.post.mock.mockImplementation(async (_url: string, body: string) => ({ data: new URLSearchParams(body).get("page_number") === "0" ? gifts : report() }));
    const events = await provider.listReplayEvents(config, start, end);
    assert.deepEqual(events.map((e) => e.amount), [22.91, 546]);
  });

  it("rejects with Kingdom Funding's error text instead of reporting zero gifts", async () => {
    axiosMock.post.mock.mockImplementation(async () => ({ data: "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<nm_response>\n<error_response>Invalid security key</error_response>\n</nm_response>" }));
    await assert.rejects(provider.listReplayEvents(config, start, end), (err: Error & { statusCode?: number }) => {
      assert.match(err.message, /Invalid security key/);
      assert.equal(err.statusCode, 400);
      return true;
    });
  });

  it("skips a sale made outside the range (the Query API filters on last-modified)", async () => {
    axiosMock.post.mock.mockImplementation(async () => ({ data: report(txnXml("9003", "5.00", "20261120100000")) }));
    const events = await provider.listReplayEvents(config, start, end);
    assert.equal(events.length, 0);
  });

  const makeRepos = (customer: { personId: string } | null) => ({
    customer: { load: mock.fn(async () => customer) },
    eventLog: { save: mock.fn(async (e: EventLog) => e) },
    donation: {
      loadByTransactionId: mock.fn(async (): Promise<null> => null),
      saveOnce: mock.fn(async (d: Donation, _funds?: unknown) => ({ ...d, id: "DON1" }))
    },
    donationBatch: { getOrCreateCurrent: mock.fn(async () => ({ id: "BAT1" })) },
    subscription: { loadByCustomerId: mock.fn(async (): Promise<unknown[]> => []) },
    subscriptionFunds: { loadBySubscriptionId: mock.fn(async (): Promise<unknown[]> => []) },
    fund: { getOrCreateGeneral: mock.fn(async () => ({ id: "GENERAL" })) }
  });

  const listed = async (extra: string) => {
    axiosMock.post.mock.mockImplementation(async () => ({ data: report(txnXml("9001", "50.00", "20261205143000", extra)) }));
    return (await provider.listReplayEvents(config, start, end))[0] as ReplayEvent;
  };

  it("imports a listed sale under its transaction id for the vault's donor", async () => {
    const event = await listed("<customer_vault_id>vault-1</customer_vault_id>");
    const repos = makeRepos({ personId: "PER1" });
    await provider.importReplayEvent(config, "CHU1", event, repos as never);

    assertObjectContains(repos.eventLog.save.mock.calls[0].arguments[0], { churchId: "CHU1", provider: "kingdomfunding", providerId: "9001" });
    const saved = repos.donation.saveOnce.mock.calls[0].arguments[0];
    assertObjectContains(saved, { churchId: "CHU1", personId: "PER1", transactionId: "9001", amount: 50, status: "complete", method: "Card" });
    assert.equal(saved.donationDate, "2026-12-05");
    assert.deepEqual(repos.donation.saveOnce.mock.calls[0].arguments[1], [{ churchId: "CHU1", fundId: "GENERAL", amount: 50 }]);
  });

  it("imports a sale with no known donor unassigned instead of skipping it", async () => {
    const event = await listed("");
    const repos = makeRepos(null);
    await provider.importReplayEvent(config, "CHU1", event, repos as never);
    assert.equal(repos.donation.saveOnce.mock.callCount(), 1);
    const saved = repos.donation.saveOnce.mock.calls[0].arguments[0];
    assert.equal(saved.personId, undefined);
    assert.equal(saved.transactionId, "9001");
  });
});

describe("KingdomFundingGatewayProvider failed recurring gifts", () => {
  const provider = new KingdomFundingGatewayProvider();
  const secret = "whsec";
  const config = { webhookKey: secret, privateKey: "sk_key", churchId: "CHU1" } as GatewayConfig;
  const sigHeader = (raw: string) => `t=n1,s=${crypto.createHmac("sha256", secret).update(`n1.${raw}`, "utf-8").digest("hex")}`;

  // NMI's documented transaction.sale.failure body: transaction id at the top, amount/source/decline text under action.
  const failure = (source: string, extraBody: Record<string, unknown> = {}) => JSON.stringify({
    event_id: "evt_fail_1",
    event_type: "transaction.sale.failure",
    event_body: {
      transaction_id: "7001",
      transaction_type: "cc",
      condition: "failed",
      requested_amount: "25.00",
      card: { cc_number: "4xxxxxxxxxxx1111", cc_type: "visa" },
      action: { amount: "25.00", action_type: "sale", date: "20261207110000", success: "0", source, response_text: "DECLINE", response_code: "200" },
      ...extraBody
    }
  });

  beforeEach(() => {
    axiosMock.post = mock.fn();
    spy(mock.method(console, "error", () => {}));
  });
  afterEach(() => restoreSpies());

  it("turns a declined recurring sale into failed.charge and processes it", async () => {
    const raw = failure("recurring", { customer_vault_id: "vault-1" });
    const result = await provider.verifyWebhookSignature(config, { "webhook-signature": sigHeader(raw) }, raw);
    assert.equal(result.success, true);
    assert.equal(result.shouldProcess, true);
    assert.equal(result.eventType, "failed.charge");
    assert.equal(result.eventId, "evt_fail_1");
    assertObjectContains(result.eventData, { id: "7001", reference_number: "7001", amount: "25.00", customer_vault_id: "vault-1", last_4: "1111", failure_message: "DECLINE" });
    assert.equal(axiosMock.post.mock.callCount(), 0);
  });

  it("looks the donor's vault up by transaction id when the webhook does not carry it", async () => {
    axiosMock.post.mock.mockImplementation(async () => ({ data: report(txnXml("7001", "25.00", "20261207110000", "<customer_vault_id>vault-9</customer_vault_id>")) }));
    const raw = failure("recurring");
    const result = await provider.verifyWebhookSignature(config, { "webhook-signature": sigHeader(raw) }, raw);
    assert.equal(result.shouldProcess, true);
    assert.equal(bodyParams(axiosMock.post.mock.calls[0]).get("transaction_id"), "7001");
    assert.equal(result.eventData.customer_vault_id, "vault-9");
  });

  it("drops a declined one-time checkout sale (the donor saw the decline on screen)", async () => {
    const raw = failure("api", { customer_vault_id: "vault-1" });
    const result = await provider.verifyWebhookSignature(config, { "webhook-signature": sigHeader(raw) }, raw);
    assert.equal(result.success, true);
    assert.equal(result.shouldProcess, false);
  });

  it("copies the order id of a successful sale onto eventData.order_id", async () => {
    const raw = JSON.stringify({ event_id: "evt_ok_1", event_type: "transaction.sale.success", event_body: { transaction_id: "8001", order_id: "DON1", customer_vault_id: "vault-1", action: { amount: "25.00", action_type: "sale", source: "api" } } });
    const result = await provider.verifyWebhookSignature(config, { "webhook-signature": sigHeader(raw) }, raw);
    assert.equal(result.shouldProcess, true);
    assert.equal(result.eventType, "succeeded.charge");
    assert.equal(result.eventData.id, "8001");
    assert.equal(result.eventData.order_id, "DON1");
  });

  it("classifies failed.charge as a failed donation", () => {
    assert.deepEqual(provider.classifyWebhookEvent("failed.charge"), { action: "donation", status: "failed" });
  });

  it("logs the failure against the donor's vault with the decline text the Failed Gifts page shows", async () => {
    const raw = failure("recurring", { customer_vault_id: "vault-1" });
    const result = await provider.verifyWebhookSignature(config, { "webhook-signature": sigHeader(raw) }, raw);
    const repos = { eventLog: { save: mock.fn(async (e: EventLog) => e) } };
    await provider.logEvent("CHU1", raw, result.eventData, repos as never);
    assertObjectContains(repos.eventLog.save.mock.calls[0].arguments[0], { eventType: "failed.charge", customerId: "vault-1", providerId: "evt_fail_1", message: "DECLINE" });
  });

  const donationRepos = (customer: { personId: string } | null) => ({
    customer: { load: mock.fn(async () => customer) },
    donation: {
      loadByTransactionId: mock.fn(async (): Promise<null> => null),
      saveOnce: mock.fn(async (d: Donation, _funds?: unknown) => ({ ...d, id: "DON1" }))
    },
    donationBatch: { getOrCreateCurrent: mock.fn(async () => ({ id: "BAT1" })) },
    subscription: { loadByCustomerId: mock.fn(async () => [{ id: "SUB1" }]) },
    subscriptionFunds: { loadBySubscriptionId: mock.fn(async () => [{ fundId: "MISSIONS", amount: 25 }]) },
    fund: { getOrCreateGeneral: mock.fn(async () => ({ id: "GENERAL" })) }
  });

  it("records the failed gift for the donor with the subscription's funds", async () => {
    const raw = failure("recurring", { customer_vault_id: "vault-1" });
    const result = await provider.verifyWebhookSignature(config, { "webhook-signature": sigHeader(raw) }, raw);
    const repos = donationRepos({ personId: "PER1" });
    await provider.logDonation(config, "CHU1", result.eventData, repos as never, "failed");
    const saved = repos.donation.saveOnce.mock.calls[0].arguments[0];
    assertObjectContains(saved, { personId: "PER1", transactionId: "7001", amount: 25, status: "failed" });
    assert.equal(saved.donationDate, "2026-12-07");
    assert.deepEqual(repos.donation.saveOnce.mock.calls[0].arguments[1], [{ churchId: "CHU1", fundId: "MISSIONS", amount: 25 }]);
  });

  it("writes no failed gift when no donor can be found (it could not be emailed or retried)", async () => {
    const raw = failure("recurring", { customer_vault_id: "vault-unknown" });
    const result = await provider.verifyWebhookSignature(config, { "webhook-signature": sigHeader(raw) }, raw);
    const repos = donationRepos(null);
    await provider.logDonation(config, "CHU1", result.eventData, repos as never, "failed");
    assert.equal(repos.donation.saveOnce.mock.callCount(), 0);
  });
});

describe("KingdomFundingGatewayProvider.retryFailedPayment", () => {
  const provider = new KingdomFundingGatewayProvider();
  const config = { privateKey: "sk_key", churchId: "CHU1" } as GatewayConfig;
  const failed = { id: "DON1", churchId: "CHU1", transactionId: "7001", personId: "PER1", amount: 25 };
  const reposWith = (customer: { id: string } | null) => ({ customer: { loadByPersonAndProvider: mock.fn(async () => customer) } });

  beforeEach(() => {
    axiosMock.post = mock.fn();
    spy(mock.method(console, "error", () => {}));
  });
  afterEach(() => restoreSpies());

  it("charges the donor's saved vault once for the failed amount and returns the new transaction id", async () => {
    axiosMock.post.mock.mockImplementation(async () => ({ data: "response=1&responsetext=SUCCESS&transactionid=8001" }));
    const repos = reposWith({ id: "vault-1" });
    const result = await provider.retryFailedPayment(config, failed, repos as never);
    assert.deepEqual(result, { success: true, transactionId: "8001" });
    assert.equal(repos.customer.loadByPersonAndProvider.mock.calls[0].arguments.join("|"), "CHU1|PER1|kingdomfunding");
    assert.equal(axiosMock.post.mock.callCount(), 1);
    const p = bodyParams(axiosMock.post.mock.calls[0]);
    assert.equal(p.get("type"), "sale");
    assert.equal(p.get("customer_vault_id"), "vault-1");
    assert.equal(p.get("amount"), "25.00");
    assert.equal(p.get("orderid"), "DON1");
  });

  it("returns the decline text when the card is declined again", async () => {
    axiosMock.post.mock.mockImplementation(async () => ({ data: "response=2&responsetext=DECLINE&transactionid=8002" }));
    const result = await provider.retryFailedPayment(config, failed, reposWith({ id: "vault-1" }) as never);
    assert.deepEqual(result, { success: false, error: "DECLINE" });
    assert.equal(axiosMock.post.mock.callCount(), 1);
  });

  for (const [label, donation, customer] of [
    ["no donor", { ...failed, personId: undefined }, { id: "vault-1" }],
    ["no saved payment method", failed, null],
    ["no amount", { ...failed, amount: 0 }, { id: "vault-1" }]
  ] as const) {
    it(`refuses without calling the gateway when there is ${label}`, async () => {
      const result = await provider.retryFailedPayment(config, donation, reposWith(customer) as never);
      assert.equal(result.success, false);
      assert.ok(result.error);
      assert.equal(axiosMock.post.mock.callCount(), 0);
    });
  }
});
