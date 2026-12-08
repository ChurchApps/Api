/** Tests the server-owned exchange-rate cache and the group-by-currency conversion behind the giving dashboards. */
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";

// Jest could not load the ESM-only @churchapps/helpers build, so the test mirrors the one pure function used here.
mock.module("@churchapps/helpers", {
  exports: {
    CurrencyHelper: {
      convertAmount: (amount: number, from: string, to: string, rates: Record<string, number>) => {
        if ((from || "USD").toUpperCase() === (to || "USD").toUpperCase()) return amount;
        const rate = rates?.[(from || "USD").toUpperCase()];
        return rate ? Number((amount / rate).toFixed(2)) : amount;
      }
    }
  }
});

const usdRates = { EUR: 0.8, GBP: 0.5 };
const resolved = async (..._args: unknown[]): Promise<unknown> => ({ data: { base: "USD", date: "2026-09-18", rates: usdRates } });
let axiosGetMock = mock.fn(resolved);
mock.module("axios", { exports: { default: { get: (...args: unknown[]) => axiosGetMock(...args) } } });

const { ExchangeRateHelper } = await import("../ExchangeRateHelper.js");

beforeEach(() => {
  mock.timers.reset();
  ExchangeRateHelper.clearCache();
  axiosGetMock = mock.fn(resolved);
});

describe("ExchangeRateHelper.getRateTable", () => {
  it("fetches frankfurter for the church currency and caches it per base", async () => {
    const first = await ExchangeRateHelper.getRateTable("usd");
    const second = await ExchangeRateHelper.getRateTable("USD");

    assert.equal(axiosGetMock.mock.callCount(), 1);
    assert.equal(axiosGetMock.mock.calls[0].arguments[0], "https://api.frankfurter.dev/v1/latest?base=USD");
    assert.deepEqual(first, { base: "usd", rates: usdRates, asOf: "2026-09-18" });
    assert.deepEqual(second.rates, usdRates);

    await ExchangeRateHelper.getRateTable("eur");
    assert.equal(axiosGetMock.mock.callCount(), 2);
  });

  it("refetches once the cached rates are older than 12 hours", async () => {
    mock.timers.enable({ apis: ["Date"], now: new Date("2026-09-20T00:00:00Z") });
    await ExchangeRateHelper.getRates("usd");
    mock.timers.setTime(new Date("2026-09-20T11:59:00Z").getTime());
    await ExchangeRateHelper.getRates("usd");
    assert.equal(axiosGetMock.mock.callCount(), 1);

    mock.timers.setTime(new Date("2026-09-20T12:01:00Z").getTime());
    await ExchangeRateHelper.getRates("usd");
    assert.equal(axiosGetMock.mock.callCount(), 2);
  });

  it("returns no rates instead of throwing when frankfurter is unreachable, and does not cache the failure", async () => {
    axiosGetMock.mock.mockImplementationOnce(async () => { throw new Error("ENOTFOUND"); });
    assert.deepEqual(await ExchangeRateHelper.getRates("usd"), {});

    assert.deepEqual(await ExchangeRateHelper.getRates("usd"), usdRates);
    assert.equal(axiosGetMock.mock.callCount(), 2);
  });

  it("ignores a base that is not a 3-letter currency code", async () => {
    assert.deepEqual(await ExchangeRateHelper.getRates("usd&symbols=x"), {});
    assert.equal(axiosGetMock.mock.callCount(), 0);
  });
});

describe("ExchangeRateHelper.convertTotals", () => {
  it("converts each currency group into the church currency and flags the result", () => {
    const result = ExchangeRateHelper.convertTotals([{ currency: "usd", amount: 100 }, { currency: "EUR", amount: 80 }], "usd", usdRates);
    assert.deepEqual(result, {
      totalAmount: 200,
      currency: "usd",
      isConverted: true,
      amountsByCurrency: [{ currency: "usd", amount: 100 }, { currency: "eur", amount: 80 }]
    });
  });

  it("treats gifts without a currency as the church currency", () => {
    const result = ExchangeRateHelper.convertTotals([{ currency: null, amount: 50 }, { currency: "", amount: 25 }], "gbp", { USD: 2 });
    assert.equal(result.totalAmount, 75);
    assert.equal(result.isConverted, false);
    assert.deepEqual(result.amountsByCurrency, [{ currency: "gbp", amount: 75 }]);
  });

  it("leaves a currency frankfurter has no rate for unconverted", () => {
    const result = ExchangeRateHelper.convertTotals([{ currency: "ghs", amount: 40 }], "usd", usdRates);
    assert.equal(result.totalAmount, 40);
    assert.equal(result.isConverted, false);
  });

  it("is not flagged when every gift is already in the church currency", () => {
    const result = ExchangeRateHelper.convertTotals([{ currency: "USD", amount: 10 }, { currency: "usd", amount: 5 }], "usd", usdRates);
    assert.deepEqual(result, { totalAmount: 15, currency: "usd", isConverted: false, amountsByCurrency: [{ currency: "usd", amount: 15 }] });
  });
});
