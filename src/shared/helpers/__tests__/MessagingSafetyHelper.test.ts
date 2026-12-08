import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MessagingSafetyHelper } from "../MessagingSafetyHelper.js";

const yearsAgo = (years: number, offsetDays = 0) => {
  const d = new Date();
  d.setFullYear(d.getFullYear() - years);
  d.setDate(d.getDate() + offsetDays);
  return d;
};

describe("MessagingSafetyHelper", () => {
  describe("parseMinimumAge", () => {
    it("defaults to 18 when unset", () => {
      assert.equal(MessagingSafetyHelper.parseMinimumAge(null), 18);
      assert.equal(MessagingSafetyHelper.parseMinimumAge(""), 18);
      assert.equal(MessagingSafetyHelper.parseMinimumAge("  "), 18);
      assert.equal(MessagingSafetyHelper.parseMinimumAge("garbage"), 18);
    });

    it("parses configured values", () => {
      assert.equal(MessagingSafetyHelper.parseMinimumAge("0"), 0);
      assert.equal(MessagingSafetyHelper.parseMinimumAge("13"), 13);
      assert.equal(MessagingSafetyHelper.parseMinimumAge("18"), 18);
    });

    it("clamps negatives to 0", () => {
      assert.equal(MessagingSafetyHelper.parseMinimumAge("-5"), 0);
    });
  });

  describe("isRestricted", () => {
    it("never restricts when disabled or person unknown", () => {
      assert.equal(MessagingSafetyHelper.isRestricted({ birthDate: yearsAgo(5) }, 0), false);
      assert.equal(MessagingSafetyHelper.isRestricted(null, 18), false);
    });

    it("restricts by age from birthDate", () => {
      assert.equal(MessagingSafetyHelper.isRestricted({ birthDate: yearsAgo(12) }, 13), true);
      assert.equal(MessagingSafetyHelper.isRestricted({ birthDate: yearsAgo(17) }, 18), true);
      assert.equal(MessagingSafetyHelper.isRestricted({ birthDate: yearsAgo(30) }, 18), false);
    });

    it("allows at exactly the minimum age", () => {
      assert.equal(MessagingSafetyHelper.isRestricted({ birthDate: yearsAgo(13, -1) }, 13), false);
      assert.equal(MessagingSafetyHelper.isRestricted({ birthDate: yearsAgo(18, -1) }, 18), false);
    });

    it("falls back to householdRole when birthDate is missing", () => {
      assert.equal(MessagingSafetyHelper.isRestricted({ householdRole: "Child" }, 18), true);
      assert.equal(MessagingSafetyHelper.isRestricted({ householdRole: "child" }, 18), true);
      assert.equal(MessagingSafetyHelper.isRestricted({ householdRole: "CHILD" }, 18), true);
      assert.equal(MessagingSafetyHelper.isRestricted({ householdRole: "Head" }, 18), false);
      assert.equal(MessagingSafetyHelper.isRestricted({}, 18), false);
    });

    it("prefers a valid birthDate over householdRole", () => {
      assert.equal(MessagingSafetyHelper.isRestricted({ birthDate: yearsAgo(25), householdRole: "Child" }, 18), false);
    });

    it("falls back to householdRole on an invalid birthDate", () => {
      assert.equal(MessagingSafetyHelper.isRestricted({ birthDate: new Date("garbage"), householdRole: "Child" }, 18), true);
      assert.equal(MessagingSafetyHelper.isRestricted({ birthDate: new Date("garbage") }, 18), false);
    });
  });

  describe("disablePrivateMessages", () => {
    it("restricts a flagged person regardless of age", () => {
      assert.equal(MessagingSafetyHelper.isRestricted({ birthDate: yearsAgo(40), disablePrivateMessages: true }, 18), true);
      assert.equal(MessagingSafetyHelper.isRestricted({ birthDate: yearsAgo(40), disablePrivateMessages: 1 }, 18), true);
    });

    it("restricts a flagged person even when the age rule is off", () => {
      assert.equal(MessagingSafetyHelper.isRestricted({ birthDate: yearsAgo(40), disablePrivateMessages: true }, 0), true);
    });

    it("does not restrict an unflagged adult", () => {
      assert.equal(MessagingSafetyHelper.isRestricted({ birthDate: yearsAgo(40), disablePrivateMessages: false }, 18), false);
      assert.equal(MessagingSafetyHelper.isRestricted({ birthDate: yearsAgo(40), disablePrivateMessages: 0 }, 18), false);
      assert.equal(MessagingSafetyHelper.isRestricted({ birthDate: yearsAgo(40), disablePrivateMessages: null }, 18), false);
    });
  });

  describe("restrictionReason", () => {
    it("names the flag before the age rule", () => {
      assert.equal(MessagingSafetyHelper.restrictionReason({ birthDate: yearsAgo(10), disablePrivateMessages: true }, 18), "messagingDisabled");
      assert.equal(MessagingSafetyHelper.restrictionReason({ birthDate: yearsAgo(10) }, 18), "ageRestricted");
      assert.equal(MessagingSafetyHelper.restrictionReason({ birthDate: yearsAgo(40) }, 18), null);
      assert.equal(MessagingSafetyHelper.restrictionReason(null, 18), null);
    });
  });
});
