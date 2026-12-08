import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import type { GatewayConfig, GatewayInterval } from "../IGatewayProvider.js";

// Stub Environment and axios for unit isolation.
mock.module("../../Environment.js", { exports: { Environment: { membershipApi: "http://test" } } });
const axiosMock = { post: mock.fn(), get: mock.fn() };
mock.module("axios", { exports: { default: axiosMock } });

const { KingdomFundingGatewayProvider } = await import("../KingdomFundingGatewayProvider.js");

// jest.restoreAllMocks() for the spies only: mock.restoreAll() would also undo this file's mock.module registrations.
const spies: { mock: { restore(): void } }[] = [];
const spy = <T extends { mock: { restore(): void } }>(m: T) => { spies.push(m); return m; };
const restoreSpies = () => { for (const s of spies.splice(0)) s.mock.restore(); };

const provider = new KingdomFundingGatewayProvider();
const config = { privateKey: "sk", settings: {} } as GatewayConfig;

// Far-future anchor so the schedule does NOT start today (skips the charge-today call):
// 2 posts only — [0] add_customer (vault), [1] add_subscription.
const FUTURE_ANCHOR = Math.floor(new Date("2099-06-15T00:00:00Z").getTime() / 1000);

const bodyOf = (callIndex: number) => new URLSearchParams(axiosMock.post.mock.calls[callIndex].arguments[1] as string);
const findCall = (predicate: (p: URLSearchParams) => boolean) =>
  axiosMock.post.mock.calls.map((c) => new URLSearchParams(c.arguments[1] as string)).find(predicate);

beforeEach(() => {
  axiosMock.post = mock.fn(async () => ({ data: "response=1&customer_vault_id=v1&subscription_id=sub1&transactionid=tx1" }));
  spy(mock.method(console, "error", () => {}));
});
afterEach(() => restoreSpies());

describe("KingdomFundingGatewayProvider.createSubscription interval mapping (NMI)", () => {
  const run = (interval: GatewayInterval | string) =>
    provider.createSubscription(config, { amount: 10, interval, id: "tok-collectjs-1234567890-abc", billing_cycle_anchor: FUTURE_ANCHOR, person: { name: "A B", email: "a@b.com" } });

  // The frontend sends an OBJECT { interval_count, interval: <bare unit> } (DonationHelper.getInterval).
  it("biweekly -> day_frequency 14 (count*7), no month_frequency", async () => {
    const r = await run({ interval_count: 2, interval: "week" });
    assert.equal(r.success, true);
    const sub = findCall((p) => p.get("recurring") === "add_subscription")!;
    assert.equal(sub.get("day_frequency"), "14");
    assert.equal(sub.get("month_frequency"), null);
  });

  it("quarterly -> month_frequency 3", async () => {
    await run({ interval_count: 3, interval: "month" });
    const sub = findCall((p) => p.get("recurring") === "add_subscription")!;
    assert.equal(sub.get("month_frequency"), "3");
    assert.equal(sub.get("day_frequency"), null);
  });

  it("annually -> month_frequency 12", async () => {
    await run({ interval_count: 1, interval: "year" });
    const sub = findCall((p) => p.get("recurring") === "add_subscription")!;
    assert.equal(sub.get("month_frequency"), "12");
  });

  it("weekly -> day_frequency 7", async () => {
    await run({ interval_count: 1, interval: "week" });
    assert.equal(findCall((p) => p.get("recurring") === "add_subscription")!.get("day_frequency"), "7");
  });

  // Legacy string form must still map correctly (fallback path).
  it("legacy string 'biweekly' -> day_frequency 14", async () => {
    await run("biweekly");
    assert.equal(findCall((p) => p.get("recurring") === "add_subscription")!.get("day_frequency"), "14");
  });

  it("vaults the fresh token then schedules against the returned customer_vault_id", async () => {
    await run({ interval_count: 1, interval: "month" });
    assert.equal(bodyOf(0).get("customer_vault"), "add_customer");
    assert.equal(bodyOf(0).get("payment_token"), "tok-collectjs-1234567890-abc");
    assert.equal(findCall((p) => p.get("recurring") === "add_subscription")!.get("customer_vault_id"), "v1");
  });
});

describe("KingdomFundingGatewayProvider.attachPaymentMethod (NMI)", () => {
  it("strips a legacy 'nonce-' prefix before sending payment_token to NMI", async () => {
    const pm = await provider.attachPaymentMethod(config, "nonce-tok123", { customerId: "v1", name: "A B" });
    const call = findCall((p) => p.get("customer_vault") === "add_billing")!;
    assert.equal(call.get("payment_token"), "tok123"); // not "nonce-tok123"
    assert.equal(pm.id, "v1"); // persisted id is the customer_vault_id
  });
});
