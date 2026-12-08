import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type { Gateway } from "../../models/index.js";
import { assertCalledWith } from "../../../../__tests__/assertHelpers.js";

let loadMulipleChurches = mock.fn<(...args: unknown[]) => Promise<unknown>>();
mock.module("../../../../shared/infrastructure/index.js", { exports: { BaseController: class {} } });
// The getter reads the current mock, which beforeEach recreates (jest's mockReset).
mock.module("../../../../shared/infrastructure/RepoManager.js", { exports: { RepoManager: { getRepos: mock.fn(async () => ({ setting: { loadMulipleChurches: (...args: unknown[]) => loadMulipleChurches(...args) } })) } } });
mock.module("../../../../shared/helpers/ExchangeRateHelper.js", { exports: { ExchangeRateHelper: { getRateTable: mock.fn(async (base: string) => ({ base, rates: {}, asOf: "2026-11-03" })) } } });
mock.module("../../repositories/index.js", { exports: {} });

const { GivingBaseController } = await import("../GivingBaseController.js");

class TestController extends GivingBaseController {
  public run(churchId: string) { return this.loadChurchRates(churchId); }
}

const makeController = (gateways: Gateway[]) => {
  const c = new TestController();
  Object.assign(c, { repos: { gateway: { loadAll: mock.fn(async () => gateways) } } });
  return c;
};

describe("GivingBaseController.loadChurchRates church currency", () => {
  beforeEach(() => { loadMulipleChurches = mock.fn(); });

  it("uses the church currency setting when there is no gateway", async () => {
    loadMulipleChurches.mock.mockImplementation(async () => [{ keyName: "currency", value: "PHP" }]);
    const result = await makeController([]).run("CHU1");
    assert.equal(result.currency, "php");
    assertCalledWith(loadMulipleChurches, ["currency"], ["CHU1"]);
  });

  it("keeps the gateway currency when a provider exists", async () => {
    loadMulipleChurches.mock.mockImplementation(async () => [{ keyName: "currency", value: "php" }]);
    const result = await makeController([{ currency: "eur" }]).run("CHU1");
    assert.equal(result.currency, "eur");
  });

  it("falls back to usd with no gateway and no setting", async () => {
    loadMulipleChurches.mock.mockImplementation(async () => []);
    const result = await makeController([]).run("CHU1");
    assert.equal(result.currency, "usd");
  });

  it("falls back to usd when the settings lookup fails", async () => {
    loadMulipleChurches.mock.mockImplementation(async () => { throw new Error("db down"); });
    const result = await makeController([]).run("CHU1");
    assert.equal(result.currency, "usd");
  });
});
