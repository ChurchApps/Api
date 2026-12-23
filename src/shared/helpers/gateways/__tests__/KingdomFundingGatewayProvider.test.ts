import assert from "node:assert/strict";
import crypto from "crypto";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import type { GatewayConfig } from "../IGatewayProvider.js";

// Stub the Environment helper for unit isolation.
mock.module("../../Environment.js", { exports: { Environment: { membershipApi: "http://test" } } });

const { KingdomFundingGatewayProvider } = await import("../KingdomFundingGatewayProvider.js");

// jest.restoreAllMocks() for the spies only: mock.restoreAll() would also undo this file's mock.module registrations.
const spies: { mock: { restore(): void } }[] = [];
const spy = <T extends { mock: { restore(): void } }>(m: T) => { spies.push(m); return m; };
const restoreSpies = () => { for (const s of spies.splice(0)) s.mock.restore(); };

describe("KingdomFundingGatewayProvider.verifyWebhookSignature (NMI)", () => {
  const provider = new KingdomFundingGatewayProvider();
  const secret = "test-webhook-secret";
  const config = { webhookKey: secret } as GatewayConfig;

  // NMI signs `<nonce>.<rawBody>` with HMAC-SHA256 and sends `Webhook-Signature: t=<nonce>,s=<hex>`.
  const sigHeader = (raw: string, key: string = secret, nonce = "abc123") => {
    const s = crypto.createHmac("sha256", key).update(`${nonce}.${raw}`, "utf-8").digest("hex");
    return `t=${nonce},s=${s}`;
  };

  const saleEvent = {
    event_id: "evt_1",
    event_type: "transaction.sale.success",
    event_body: { transaction: { transaction_id: "12345", amount: "50.00", cc_type: "Visa", cc_last_4: "4242", customer_vault_id: "v-1" } }
  };
  const rawBody = JSON.stringify(saleEvent);

  beforeEach(() => {
    spy(mock.method(console, "error", () => {}));
  });
  afterEach(() => {
    restoreSpies();
  });

  it("verifies a signed card sale and normalizes it to succeeded.charge", async () => {
    const result = await provider.verifyWebhookSignature(config, { "webhook-signature": sigHeader(rawBody) }, rawBody);
    assert.equal(result.success, true);
    assert.equal(result.shouldProcess, true);
    assert.equal(result.eventType, "succeeded.charge");
    assert.equal(result.eventId, "evt_1");
    assert.equal(result.eventData.id, "12345");
    assert.equal(result.eventData.reference_number, "12345");
    assert.equal(result.eventData.amount, "50.00");
    assert.equal(result.eventData.last_4, "4242");
    assert.equal(result.eventData.paymentType, "card");
    assert.equal(result.eventData.customer_vault_id, "v-1");
  });

  it("verifies a signed raw Buffer body (local dev bodyParser.raw)", async () => {
    const result = await provider.verifyWebhookSignature(config, { "webhook-signature": sigHeader(rawBody) }, Buffer.from(rawBody, "utf-8"));
    assert.equal(result.success, true);
    assert.equal(result.shouldProcess, true);
    assert.equal(result.eventType, "succeeded.charge");
    assert.equal(result.eventData.id, "12345");
  });

  it("normalizes a settled ACH event to status.settled and processes it", async () => {
    const settled = JSON.stringify({
      event_id: "evt_2",
      event_type: "check.status.settled",
      event_body: { transaction: { transaction_id: "777", amount: "25.00", check_account: "1234567890" } }
    });
    const result = await provider.verifyWebhookSignature(config, { "webhook-signature": sigHeader(settled) }, settled);
    assert.equal(result.success, true);
    assert.equal(result.shouldProcess, true);
    assert.equal(result.eventType, "status.settled");
    assert.equal(result.eventData.paymentType, "bank");
    assert.equal(result.eventData.last_4, "7890");
  });

  it("normalizes a pending ACH event to status.originated and does NOT process it yet", async () => {
    const pending = JSON.stringify({
      event_id: "evt_3",
      event_type: "check.status.pending",
      event_body: { transaction: { transaction_id: "888", amount: "25.00", check_account: "1234567890" } }
    });
    const result = await provider.verifyWebhookSignature(config, { "webhook-signature": sigHeader(pending) }, pending);
    assert.equal(result.success, true);
    assert.equal(result.shouldProcess, false);
    assert.equal(result.eventType, "status.originated");
  });

  it("does not process unrelated transaction events", async () => {
    const declined = JSON.stringify({ event_id: "evt_4", event_type: "transaction.sale.failure", event_body: { transaction: { transaction_id: "9" } } });
    const result = await provider.verifyWebhookSignature(config, { "webhook-signature": sigHeader(declined) }, declined);
    assert.equal(result.success, true);
    assert.equal(result.shouldProcess, false);
  });

  it("treats a void as the sale being refunded, but not a refund, which names no sale", async () => {
    const raw = (type: string) => JSON.stringify({ event_id: "evt_5", event_type: type, event_body: { transaction_id: "8584341675", action: { amount: "11.00" } } });
    const verify = (type: string) => provider.verifyWebhookSignature(config, { "webhook-signature": sigHeader(raw(type)) }, raw(type));
    const voided = await verify("transaction.void.success");
    assert.equal(voided.shouldProcess, true);
    assert.equal(voided.eventData.id, "8584341675");
    assert.deepEqual(provider.classifyWebhookEvent(voided.eventType!), { action: "donation", status: "refunded" });
    assert.equal((await verify("transaction.refund.success")).shouldProcess, false);
    assert.equal((await verify("transaction.void.failure")).shouldProcess, false);
  });

  it("rejects when no webhook secret is configured", async () => {
    const result = await provider.verifyWebhookSignature({ webhookKey: "" } as GatewayConfig, { "webhook-signature": sigHeader(rawBody) }, rawBody);
    assert.deepEqual(result, { success: false, shouldProcess: false });
  });

  it("rejects when the Webhook-Signature header is missing", async () => {
    const result = await provider.verifyWebhookSignature(config, {}, rawBody);
    assert.deepEqual(result, { success: false, shouldProcess: false });
  });

  it("rejects a malformed signature header (no t=/s= parts)", async () => {
    const result = await provider.verifyWebhookSignature(config, { "webhook-signature": "garbage" }, rawBody);
    assert.deepEqual(result, { success: false, shouldProcess: false });
  });

  it("rejects a body signed with the wrong secret", async () => {
    const result = await provider.verifyWebhookSignature(config, { "webhook-signature": sigHeader(rawBody, "wrong-secret") }, rawBody);
    assert.deepEqual(result, { success: false, shouldProcess: false });
  });

  it("rejects a body signed under a different nonce than the header claims", async () => {
    // Signature computed over nonce "real" but header advertises nonce "fake" → mismatch.
    const s = crypto.createHmac("sha256", secret).update(`real.${rawBody}`, "utf-8").digest("hex");
    const result = await provider.verifyWebhookSignature(config, { "webhook-signature": `t=fake,s=${s}` }, rawBody);
    assert.deepEqual(result, { success: false, shouldProcess: false });
  });

  it("rejects a non-hex / wrong-length signature without throwing", async () => {
    const result = await provider.verifyWebhookSignature(config, { "webhook-signature": "t=abc123,s=not-a-hex-sig" }, rawBody);
    assert.deepEqual(result, { success: false, shouldProcess: false });
  });

  it("rejects a correctly signed but malformed JSON body", async () => {
    const malformed = "{ not json";
    const result = await provider.verifyWebhookSignature(config, { "webhook-signature": sigHeader(malformed) }, malformed);
    assert.deepEqual(result, { success: false, shouldProcess: false });
  });
});

describe("KingdomFundingGatewayProvider webhook dedup key", () => {
  it("logs webhook events under the NMI event id the controller dedups on", async () => {
    const provider = new KingdomFundingGatewayProvider();
    const secret = "k";
    const raw = JSON.stringify({ event_id: "evt_9", event_type: "transaction.sale.success", event_body: { transaction: { transaction_id: "555", amount: "5.00" } } });
    const s = crypto.createHmac("sha256", secret).update(`n.${raw}`, "utf-8").digest("hex");
    const result = await provider.verifyWebhookSignature({ webhookKey: secret } as GatewayConfig, { "webhook-signature": `t=n,s=${s}` }, raw);
    const save = mock.fn((_e: { providerId?: string }) => {});
    await provider.logEvent("C1", raw, result.eventData, { eventLog: { save } });
    assert.equal(result.eventId, "evt_9");
    assert.equal(save.mock.calls[0].arguments[0].providerId, "evt_9");
  });
});

// The charge route logs NMI's direct-post response, which carries only `transactionid`.
// An empty providerId ("") is not exempt from idx_eventLogs_church_provider, so the second
// such charge in a church hit ER_DUP_ENTRY and its donation was never recorded.
describe("KingdomFundingGatewayProvider charge event log key", () => {
  const provider = new KingdomFundingGatewayProvider();

  it("logs a direct charge under its NMI transaction id", async () => {
    const save = mock.fn((_e: { providerId?: string }) => {});
    const chargeData = { response: "1", transactionid: "1234567890", reference_number: "1234567890", status: "active" };
    await provider.logEvent("C1", chargeData, chargeData, { eventLog: { save } });
    assert.equal(save.mock.calls[0].arguments[0].providerId, "1234567890");
  });

  it("leaves providerId unset (NULL, exempt from the unique index) when there is no id at all", async () => {
    const save = mock.fn((_e: { providerId?: string }) => {});
    await provider.logEvent("C1", {}, {}, { eventLog: { save } });
    assert.equal(save.mock.calls[0].arguments[0].providerId, undefined);
  });
});
