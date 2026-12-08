import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DonationRequestGuard } from "../DonationRequestGuard.js";

describe("DonationRequestGuard.validateFunds", () => {
  it("accepts splits equal to or below the charged amount", () => {
    assert.equal(DonationRequestGuard.validateFunds(10, [{ id: "a", amount: 6 }, { id: "b", amount: 4 }]), null);
    assert.equal(DonationRequestGuard.validateFunds(10.33, [{ id: "a", amount: 10 }]), null);
  });

  it("rejects splits above the charged amount", () => {
    assert.match(DonationRequestGuard.validateFunds(1, [{ id: "a", amount: 10000 }]), /exceed/);
    assert.match(DonationRequestGuard.validateFunds(10, [{ id: "a", amount: 5 }, { id: "b", amount: 5.01 }]), /exceed/);
  });

  it("rejects negative, missing or non-numeric amounts", () => {
    assert.notEqual(DonationRequestGuard.validateFunds(10, [{ id: "a", amount: 20 }, { id: "b", amount: -10 }]), null);
    assert.notEqual(DonationRequestGuard.validateFunds(10, []), null);
    assert.notEqual(DonationRequestGuard.validateFunds(0, [{ id: "a", amount: 0 }]), null);
    assert.notEqual(DonationRequestGuard.validateFunds("x", [{ id: "a", amount: 1 }]), null);
  });
});

describe("DonationRequestGuard.resolvePersonId", () => {
  it("forces a signed-in donor to their own person", () => {
    assert.equal(DonationRequestGuard.resolvePersonId("victim", { id: "u1", personId: "me" }, false), "me");
  });

  it("lets donation editors attribute to anyone", () => {
    assert.equal(DonationRequestGuard.resolvePersonId("other", { id: "u1", personId: "me" }, true), "other");
  });

  it("leaves guest checkout attribution alone", () => {
    assert.equal(DonationRequestGuard.resolvePersonId("guest", {}, false), "guest");
  });
});
