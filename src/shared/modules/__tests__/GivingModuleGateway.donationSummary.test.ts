import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";

let donation: { amount: number; currency?: string | null };
let gateways: { currency?: string | null }[];
let loadSetting = mock.fn(async (_churchId: string, _keyName: string): Promise<string | null> => null);

const repos = {
  donation: { load: async () => donation },
  fundDonation: { loadByDonationId: async () => [{ fundId: "f1", amount: 50 }] },
  fund: { load: async () => ({ name: "General Fund" }) },
  gateway: { loadAll: async () => gateways }
};
mock.module("../../infrastructure/RepoManager.js", { exports: { RepoManager: { getRepos: async () => repos } } });
mock.module("../../infrastructure/KyselyPool.js", { exports: { KyselyPool: { getDb: mock.fn() } } });
mock.module("../MembershipModuleGateway.js", { exports: { getMembershipModuleGateway: () => ({ loadSetting: (churchId: string, keyName: string) => loadSetting(churchId, keyName) }) } });

const { getGivingModuleGateway } = await import("../GivingModuleGateway.js");
const currency = async () => (await getGivingModuleGateway().loadDonationSummary("c1", "d1"))?.currency;

describe("GivingModuleGateway.loadDonationSummary currency", () => {
  beforeEach(() => {
    donation = { amount: 50, currency: null };
    gateways = [{ currency: "GHS" }];
    loadSetting = mock.fn(async () => null);
  });

  it("keeps the currency saved with the gift", async () => {
    donation.currency = "eur";
    assert.equal(await currency(), "eur");
  });

  it("uses the church's gateway currency when the gift has none", async () => {
    assert.equal(await currency(), "ghs");
  });

  it("uses the church's currency setting when no gateway has one", async () => {
    gateways = [];
    loadSetting = mock.fn(async () => "NGN");
    assert.equal(await currency(), "ngn");
    assert.deepEqual(loadSetting.mock.calls[0].arguments, ["c1", "currency"]);
  });

  it("falls back to usd when the church has no currency or the lookup fails", async () => {
    gateways = [];
    assert.equal(await currency(), "usd");
    loadSetting = mock.fn(async () => { throw new Error("db down"); });
    assert.equal(await currency(), "usd");
  });
});
