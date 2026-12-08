import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import type { GatewayConfig } from "../IGatewayProvider.js";

// Stub Environment and axios for unit isolation.
mock.module("../../Environment.js", { exports: { Environment: { membershipApi: "http://test" } } });
const axiosMock = { post: mock.fn(), get: mock.fn() };
mock.module("axios", { exports: { default: axiosMock } });

const { KingdomFundingGatewayProvider } = await import("../KingdomFundingGatewayProvider.js");

// jest.restoreAllMocks() for the spies only: mock.restoreAll() would also undo this file's mock.module registrations.
const spies: { mock: { restore(): void } }[] = [];
const spy = <T extends { mock: { restore(): void } }>(m: T) => { spies.push(m); return m; };
const restoreSpies = () => { for (const s of spies.splice(0)) s.mock.restore(); };

// Extract NMI form-urlencoded response params for assertion.
const bodyParams = (call: { arguments: unknown[] }): URLSearchParams => new URLSearchParams(call.arguments[1] as string);

describe("KingdomFundingGatewayProvider.processCharge (NMI)", () => {
  const provider = new KingdomFundingGatewayProvider();
  const config = { privateKey: "sk_sandbox_key", settings: {} } as GatewayConfig;

  beforeEach(() => {
    axiosMock.post = mock.fn();
    spy(mock.method(console, "error", () => {}));
  });
  afterEach(() => restoreSpies());

  // Client sends dollars; NMI requires 2-decimal string, never cents.
  it("sends whole-dollar amounts to NMI as a 2-decimal string, not cents", async () => {
    axiosMock.post.mock.mockImplementation(async () => ({ data: "response=1&transactionid=100200" }));
    const result = await provider.processCharge(config, {
      amount: 25,
      type: "card",
      id: "tok-abc-1234567890-xyz",
      person: { email: "a@b.com", firstName: "A", lastName: "B" }
    });
    assert.equal(result.success, true);
    assert.equal(result.transactionId, "100200");
    assert.equal(axiosMock.post.mock.callCount(), 1);
    const [url] = axiosMock.post.mock.calls[0].arguments as string[];
    assert.ok(url.includes("transact.php"));
    assert.equal(bodyParams(axiosMock.post.mock.calls[0]).get("amount"), "25.00"); // dollars, NOT 2500
  });

  it("preserves cents within the dollar amount (no scaling, no truncation)", async () => {
    axiosMock.post.mock.mockImplementation(async () => ({ data: "response=1&transactionid=1" }));
    await provider.processCharge(config, { amount: 12.5, type: "card", id: "tok-x" });
    assert.equal(bodyParams(axiosMock.post.mock.calls[0]).get("amount"), "12.50");
  });

  // Disambiguate by explicit fields: token → payment_token, saved → customer_vault_id.
  it("charges a fresh token via payment_token", async () => {
    axiosMock.post.mock.mockImplementation(async () => ({ data: "response=1&transactionid=1" }));
    await provider.processCharge(config, { amount: 10, type: "card", id: "collectjs-token-123" });
    const p = bodyParams(axiosMock.post.mock.calls[0]);
    assert.equal(p.get("payment_token"), "collectjs-token-123");
    assert.equal(p.get("customer_vault_id"), null);
  });

  it("charges a saved method via customer_vault_id", async () => {
    axiosMock.post.mock.mockImplementation(async () => ({ data: "response=1&transactionid=1" }));
    await provider.processCharge(config, { amount: 10, type: "card", paymentMethodId: "vault-uuid-1", id: "ignored-when-saved" });
    const p = bodyParams(axiosMock.post.mock.calls[0]);
    assert.equal(p.get("customer_vault_id"), "vault-uuid-1");
    assert.equal(p.get("payment_token"), null);
  });

  it("surfaces an NMI decline as a failed ChargeResult", async () => {
    axiosMock.post.mock.mockImplementation(async () => ({ data: "response=2&responsetext=DECLINE" }));
    const result = await provider.processCharge(config, { amount: 10, type: "card", id: "tok-x" });
    assert.equal(result.success, false);
    assert.equal(result.data.error, "DECLINE");
  });
});
