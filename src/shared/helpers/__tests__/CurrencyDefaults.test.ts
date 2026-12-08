import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CurrencyDefaults } from "../CurrencyDefaults.js";

describe("CurrencyDefaults.currencyForCountry", () => {
  it("maps ISO-2 codes", () => {
    assert.equal(CurrencyDefaults.currencyForCountry("US"), "usd");
    assert.equal(CurrencyDefaults.currencyForCountry("GH"), "ghs");
    assert.equal(CurrencyDefaults.currencyForCountry("de"), "eur");
  });

  it("maps ISO-3 codes", () => {
    assert.equal(CurrencyDefaults.currencyForCountry("KEN"), "kes");
    assert.equal(CurrencyDefaults.currencyForCountry("GBR"), "gbp");
  });

  it("maps common English names", () => {
    assert.equal(CurrencyDefaults.currencyForCountry("Kenya"), "kes");
    assert.equal(CurrencyDefaults.currencyForCountry("United Kingdom"), "gbp");
    assert.equal(CurrencyDefaults.currencyForCountry("United States of America"), "usd");
    assert.equal(CurrencyDefaults.currencyForCountry("Ireland"), "eur");
  });

  it("ignores case, whitespace and periods", () => {
    assert.equal(CurrencyDefaults.currencyForCountry("  u.s.a. "), "usd");
    assert.equal(CurrencyDefaults.currencyForCountry("NEW   ZEALAND"), "nzd");
    assert.equal(CurrencyDefaults.currencyForCountry("U.K."), "gbp");
  });

  it("returns undefined for unknown or empty countries", () => {
    assert.equal(CurrencyDefaults.currencyForCountry("Narnia"), undefined);
    assert.equal(CurrencyDefaults.currencyForCountry(""), undefined);
    assert.equal(CurrencyDefaults.currencyForCountry(undefined), undefined);
  });

  it("exports the table with lowercase ISO-4217 values", () => {
    assert.equal(CurrencyDefaults.countryCurrencies["australia"], "aud");
    Object.values(CurrencyDefaults.countryCurrencies).forEach((c) => assert.match(c, /^[a-z]{3}$/));
  });
});
