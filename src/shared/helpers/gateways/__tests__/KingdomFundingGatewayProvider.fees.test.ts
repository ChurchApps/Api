import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";

mock.module("../../Environment.js", { exports: { Environment: { membershipApi: "http://test" } } });
type AnyFn = (...args: any[]) => any; // eslint-disable-line @typescript-eslint/no-explicit-any
// Axios is read at call time, so beforeEach can swap in a fresh mock.
const axiosMock = { get: mock.fn<AnyFn>() };
mock.module("axios", { exports: { default: axiosMock } });

const { KingdomFundingGatewayProvider } = await import("../KingdomFundingGatewayProvider.js");

const spies: { mock: { restore(): void } }[] = [];
const restoreSpies = () => { for (const s of spies.splice(0)) s.mock.restore(); };
const round = (n: number) => Math.round(n * 100) / 100;

describe("KingdomFundingGatewayProvider.calculateFees", () => {
  const provider = new KingdomFundingGatewayProvider();
  const card = { flatRateKF: "0.30", transFeeKF: "3" };
  const withSettings = (data: Record<string, string>) => { axiosMock.get = mock.fn<AnyFn>(async () => ({ data })); };

  beforeEach(() => {
    axiosMock.get = mock.fn<AnyFn>();
    spies.push(mock.method(console, "warn", () => {}));
  });
  afterEach(() => restoreSpies());

  it("charges the card fee for card gifts", async () => {
    withSettings(card);
    assert.equal(await provider.calculateFees(100, "CHU1", "USD", "card"), 3.4);
  });

  it("charges bank gifts the card fee when the ACH fields were never set", async () => {
    withSettings(card);
    assert.equal(await provider.calculateFees(100, "CHU1", "USD", "bank"), 3.4);
  });

  it("charges bank gifts the card fee when the ACH fields are empty", async () => {
    withSettings({ ...card, flatRateKFACH: "", transFeeKFACH: "" });
    assert.equal(await provider.calculateFees(100, "CHU1", "USD", "bank"), 3.4);
  });

  it("charges bank gifts a flat ACH fee", async () => {
    withSettings({ ...card, flatRateKFACH: "1", transFeeKFACH: "0" });
    assert.equal(await provider.calculateFees(100, "CHU1", "USD", "bank"), 1);
  });

  it("charges bank gifts the ACH flat amount plus percent", async () => {
    withSettings({ ...card, flatRateKFACH: "1", transFeeKFACH: "0.2" });
    assert.equal(await provider.calculateFees(100, "CHU1", "USD", "bank"), round((100 + 1) / 0.998 - 100));
    assert.equal(await provider.calculateFees(100, "CHU1", "USD", "bank"), 1.2);
  });

  it("lets a church keep ACH free with 0 and 0", async () => {
    withSettings({ ...card, flatRateKFACH: "0", transFeeKFACH: "0" });
    assert.equal(await provider.calculateFees(100, "CHU1", "USD", "bank"), 0);
  });

  it("leaves the card fee unchanged when ACH fields are set", async () => {
    withSettings({ ...card, flatRateKFACH: "1", transFeeKFACH: "0" });
    assert.equal(await provider.calculateFees(100, "CHU1", "USD", "card"), 3.4);
    assert.equal(await provider.calculateFees(100, "CHU1", "USD"), 3.4);
  });

  it("falls back to the built-in default when settings cannot be loaded", async () => {
    axiosMock.get = mock.fn<AnyFn>(async () => { throw new Error("down"); });
    assert.equal(await provider.calculateFees(100, "CHU1", "USD", "bank"), round((100 + 0.3) / (1 - 0.029) - 100));
  });
});
