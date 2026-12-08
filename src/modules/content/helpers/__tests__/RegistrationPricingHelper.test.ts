import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { assertObjectContains } from "../../../../__tests__/assertHelpers.js";
import { RegistrationPricingHelper } from "../RegistrationPricingHelper.js";
import type { RegistrationCoupon, RegistrationMember, RegistrationSelection, RegistrationType } from "../../models/index.js";

// MySQL DECIMAL columns arrive as strings (or null), which the helper coerces with Number().
type DecimalPriceRow<T> = Omit<T, "price"> & { price?: number | string | null };

const typeRows: DecimalPriceRow<RegistrationType>[] = [
  { id: "t1", price: "45.00", capacity: 6 },
  { id: "t2", price: "15.00", capacity: null },
  { id: "t3", price: null }
];
const types = typeRows as RegistrationType[];

const selectionRows: DecimalPriceRow<RegistrationSelection>[] = [
  { id: "s1", price: "12.00" },
  { id: "s2", price: null }
];
const selections = selectionRows as RegistrationSelection[];

describe("RegistrationPricingHelper.isValidQuantity", () => {
  it("accepts omitted or positive integer quantities", () => {
    assert.equal(RegistrationPricingHelper.isValidQuantity(undefined), true);
    assert.equal(RegistrationPricingHelper.isValidQuantity(3), true);
  });

  it("rejects zero, negative, fractional and non-numeric quantities", () => {
    for (const q of [0, -1, 1.5, "2", NaN]) assert.equal(RegistrationPricingHelper.isValidQuantity(q), false);
  });
});

describe("RegistrationPricingHelper.computeTotal", () => {
  it("sums typed members and quantity-weighted selections (DECIMAL strings coerced)", () => {
    const members = [{ registrationTypeId: "t1" }, { registrationTypeId: "t2" }];
    const choices = [{ selectionId: "s1", quantity: 2 }];
    // 45 + 15 + 12*2 = 84
    assert.equal(RegistrationPricingHelper.computeTotal(types, selections, members, choices), 84);
  });

  it("returns 0 when there are no types or selections (today's free-event behavior)", () => {
    assert.equal(RegistrationPricingHelper.computeTotal([], [], [{ firstName: "A" } as RegistrationMember], []), 0);
  });

  it("treats null prices as 0 and defaults quantity to 1", () => {
    const members = [{ registrationTypeId: "t3" }];
    const choices = [{ selectionId: "s2" }, { selectionId: "s1" }];
    // 0 + 0 + 12 = 12
    assert.equal(RegistrationPricingHelper.computeTotal(types, selections, members, choices), 12);
  });

  it("ignores unknown type/selection ids", () => {
    const members = [{ registrationTypeId: "nope" }];
    const choices = [{ selectionId: "ghost", quantity: 3 }];
    assert.equal(RegistrationPricingHelper.computeTotal(types, selections, members, choices), 0);
  });
});

describe("RegistrationPricingHelper.applyDiscount", () => {
  it("applies a percent discount", () => {
    assert.equal(RegistrationPricingHelper.applyDiscount(100, { discountType: "percent", value: 10 }), 90);
  });
  it("applies a fixed-amount discount", () => {
    assert.equal(RegistrationPricingHelper.applyDiscount(100, { discountType: "amount", value: 25 }), 75);
  });
  it("never drives the total below 0", () => {
    assert.equal(RegistrationPricingHelper.applyDiscount(20, { discountType: "amount", value: 50 }), 0);
  });
  it("returns the total unchanged with no coupon", () => {
    assert.equal(RegistrationPricingHelper.applyDiscount(42.5, null), 42.5);
  });
});

describe("RegistrationPricingHelper.validateCoupon", () => {
  const now = new Date("2026-07-03T12:00:00Z");
  const base: RegistrationCoupon = { id: "c1", discountType: "percent", value: 10, active: true };

  it("accepts a valid coupon", () => {
    assertObjectContains(RegistrationPricingHelper.validateCoupon(base, 2, 0, now), { valid: true, discountType: "percent", value: 10 });
  });
  it("rejects a missing coupon", () => {
    assertObjectContains(RegistrationPricingHelper.validateCoupon(null, 1, 0, now), { valid: false, reason: "not-found" });
  });
  it("rejects an inactive coupon", () => {
    assert.equal(RegistrationPricingHelper.validateCoupon({ ...base, active: false }, 1, 0, now).reason, "inactive");
  });
  it("rejects a not-yet-started coupon", () => {
    assert.equal(RegistrationPricingHelper.validateCoupon({ ...base, startDate: new Date("2026-08-01") }, 1, 0, now).reason, "not-started");
  });
  it("rejects an expired coupon", () => {
    assert.equal(RegistrationPricingHelper.validateCoupon({ ...base, endDate: new Date("2026-06-01") }, 1, 0, now).reason, "expired");
  });
  it("rejects below the minimum member count", () => {
    assert.equal(RegistrationPricingHelper.validateCoupon({ ...base, minMembers: 3 }, 2, 0, now).reason, "min-members");
  });
  it("rejects once max uses is reached", () => {
    assert.equal(RegistrationPricingHelper.validateCoupon({ ...base, maxUses: 2 }, 1, 2, now).reason, "max-uses");
  });
  it("allows the final use just under maxUses", () => {
    assert.equal(RegistrationPricingHelper.validateCoupon({ ...base, maxUses: 2 }, 1, 1, now).valid, true);
  });
});

describe("RegistrationPricingHelper deposits", () => {
  const depositTypes = [
    { id: "d1", price: "300.00", depositAmount: "50.00" },
    { id: "d2", price: "100.00", depositAmount: "100.00" },
    { id: "d3", price: "100.00", depositAmount: null }
  ] as unknown as RegistrationType[];

  it("uses a deposit only when it is below the price", () => {
    assert.equal(RegistrationPricingHelper.depositFor(depositTypes[0]), 50);
    assert.equal(RegistrationPricingHelper.depositFor(depositTypes[1]), null);
    assert.equal(RegistrationPricingHelper.depositFor(depositTypes[2]), null);
  });

  it("charges deposits per attendee and full price for other types and add-ons", () => {
    const members = [{ registrationTypeId: "d1" }, { registrationTypeId: "d1" }, { registrationTypeId: "d3" }];
    const total = RegistrationPricingHelper.computeTotal(depositTypes, selections, members, [{ selectionId: "s1", quantity: 1 }]);
    assert.equal(total, 712);
    assert.equal(RegistrationPricingHelper.computeDueNow(depositTypes, selections, members, [{ selectionId: "s1", quantity: 1 }], total), 212);
  });

  it("caps the amount due now at the discounted total", () => {
    assert.equal(RegistrationPricingHelper.computeDueNow(depositTypes, [], [{ registrationTypeId: "d1" }], [], 30), 30);
  });

  it("accepts an empty deposit or one from above zero up to the price", () => {
    const valid = (depositAmount: unknown) => RegistrationPricingHelper.isValidDeposit({ price: 100, depositAmount } as unknown as RegistrationType);
    for (const d of [undefined, null, "", 25, "100.00"]) assert.equal(valid(d), true);
    for (const d of [0, -5, 100.01, "abc"]) assert.equal(valid(d), false);
  });
});
