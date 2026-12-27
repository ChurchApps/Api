import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import type { GatewayConfig } from "../IGatewayProvider.js";
import type { Donation } from "../../../../modules/giving/models/index.js";
import { assertCalledWith, assertObjectContains, objectContains } from "../../../../__tests__/assertHelpers.js";

// Stub Environment for unit isolation.
mock.module("../../../modules/index.js", { exports: { getMembershipModuleGateway: () => ({ loadChurch: async () => ({ timeZone: "America/Chicago" }) }) } });
mock.module("../../Environment.js", { exports: { Environment: { membershipApi: "http://test" } } });

const { KingdomFundingGatewayProvider } = await import("../KingdomFundingGatewayProvider.js");

// jest.restoreAllMocks() for the spies only: mock.restoreAll() would also undo this file's mock.module registrations.
const spies: { mock: { restore(): void } }[] = [];
const spy = <T extends { mock: { restore(): void } }>(m: T) => { spies.push(m); return m; };
const restoreSpies = () => { for (const s of spies.splice(0)) s.mock.restore(); };

// Webhooks arrive without fund data; recovery prevents unallocated money.
describe("KingdomFundingGatewayProvider.logDonation fund recovery", () => {
  const provider = new KingdomFundingGatewayProvider();

  const makeRepos = (overrides: Record<string, unknown> = {}) => ({
    customer: { load: mock.fn(async () => null) },
    donation: {
      loadByTransactionId: mock.fn(async () => null),
      saveOnce: mock.fn(async (d: Donation, _funds?: unknown) => ({ ...d, id: "don1" }))
    },
    donationBatch: { getOrCreateCurrent: mock.fn(async () => ({ id: "batch1" })) },
    fundDonation: { save: mock.fn(async () => ({})) },
    subscription: { loadByCustomerId: mock.fn(async (): Promise<unknown[]> => []) },
    subscriptionFunds: { loadBySubscriptionId: mock.fn(async (): Promise<unknown[]> => []) },
    fund: { getOrCreateGeneral: mock.fn(async () => ({ id: "general" })) },
    ...overrides
  });

  beforeEach(() => { spy(mock.method(console, "error", () => {})); });
  afterEach(() => restoreSpies());

  it("recovers fund splits from the donor's subscription when the webhook carries none", async () => {
    const repos = makeRepos({
      subscription: { loadByCustomerId: mock.fn(async () => [{ id: "sub1" }]) },
      subscriptionFunds: { loadBySubscriptionId: mock.fn(async () => [{ fundId: "f1", amount: 60 }, { fundId: "f2", amount: 40 }]) }
    }) as ReturnType<typeof makeRepos>;
    // auth_amount 103 (donor covered ~$3 fee) vs designated total 100 — still the right subscription.
    const eventData = { auth_amount: 103, customer: { customer_id: "cust1" }, reference_number: 555 };

    await provider.logDonation({} as GatewayConfig, "ch1", eventData, repos, "complete");

    assertCalledWith(repos.subscription.loadByCustomerId, "ch1", "cust1");
    assert.equal(repos.fund.getOrCreateGeneral.mock.callCount(), 0);
    // Fund rows ride in with the donation so they exist before donation.created fires.
    const saved = repos.donation.saveOnce.mock.calls[0].arguments[1] as unknown[];
    assert.ok(Array.isArray(saved));
    assert.ok(saved.some((f) => objectContains(f, { churchId: "ch1", fundId: "f1", amount: 60 })));
    assert.ok(saved.some((f) => objectContains(f, { fundId: "f2", amount: 40 })));
    assert.equal(saved.length, 2);
  });

  it("falls back to the General Fund when no subscription is found (never leaves money unallocated)", async () => {
    const repos = makeRepos();
    const eventData = { auth_amount: 50, customer: { customer_id: "cust1" }, reference_number: 556 };

    await provider.logDonation({} as GatewayConfig, "ch1", eventData, repos, "complete");

    assertCalledWith(repos.fund.getOrCreateGeneral, "ch1");
    const funds = repos.donation.saveOnce.mock.calls[0].arguments[1] as unknown[];
    assert.equal(funds.length, 1);
    assertObjectContains(funds[0], { fundId: "general", amount: 50 });
  });

  it("uses the funds supplied by the synchronous /charge path and skips recovery", async () => {
    const repos = makeRepos();
    const eventData = { auth_amount: 75, funds: [{ id: "fa", amount: 75 }], reference_number: 557 };

    await provider.logDonation({} as GatewayConfig, "ch1", eventData, repos, "complete");

    assert.equal(repos.subscription.loadByCustomerId.mock.callCount(), 0);
    assert.equal(repos.fund.getOrCreateGeneral.mock.callCount(), 0);
    const funds = repos.donation.saveOnce.mock.calls[0].arguments[1] as unknown[];
    assert.equal(funds.length, 1);
    assertObjectContains(funds[0], { fundId: "fa", amount: 75 });
  });

  it("saves the gateway's currency on the gift", async () => {
    const repos = makeRepos();

    await provider.logDonation({ currency: "usd" } as GatewayConfig, "ch1", { auth_amount: 75, reference_number: 559 }, repos, "complete");

    assert.equal(repos.donation.saveOnce.mock.calls[0].arguments[0].currency, "usd");
  });

  it("stores the donor's note from the /charge path as the memo and keeps the reference internal", async () => {
    const repos = makeRepos();
    const eventData = { auth_amount: 75, funds: [{ id: "fa", amount: 75 }], reference_number: 558, notes: "Youth trip" };

    await provider.logDonation({} as GatewayConfig, "ch1", eventData, repos, "complete");

    assertObjectContains(repos.donation.saveOnce.mock.calls[0].arguments[0], { memo: "Youth trip", notes: "KingdomFunding ref: 558" });
  });
});
