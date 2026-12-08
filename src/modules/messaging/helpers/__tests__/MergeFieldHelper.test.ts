import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MergeFieldHelper } from "../MergeFieldHelper.js";

describe("MergeFieldHelper gift fields", () => {
  const person = { firstName: "Donald", lastName: "Clark", displayName: "Donald Clark", email: "donald@example.com" };

  it("lists Amount, Gift Date, Fund and Receipt after the person fields", () => {
    const keys = MergeFieldHelper.availableFields.map((f) => f.key);
    assert.deepEqual(keys, [
      "{{firstName}}", "{{lastName}}", "{{displayName}}", "{{email}}", "{{donorNumber}}", "{{churchName}}", "{{amount}}", "{{giftDate}}", "{{fund}}", "{{receipt}}"
    ]);
  });

  it("fills the gift fields from extras", () => {
    const extras = { amount: "$50.00", giftDate: "Nov 8, 2026", fund: "General Fund", receipt: "<table>r</table>" };
    const result = MergeFieldHelper.resolve("Thanks {{firstName}} for {{amount}} to {{fund}} on {{giftDate}}. {{receipt}}", person, { name: "Grace" }, extras);
    assert.equal(result, "Thanks Donald for $50.00 to General Fund on Nov 8, 2026. <table>r</table>");
  });

  it("blanks the gift fields when there is no gift", () => {
    const result = MergeFieldHelper.resolve("Hi {{firstName}} {{amount}}|{{giftDate}}|{{fund}}|{{receipt}} from {{churchName}}", person, { name: "Grace" });
    assert.equal(result, "Hi Donald ||| from Grace");
  });

  it("fills the donor number from the person and blanks it when unset", () => {
    const template = "Hi {{firstName}}, donor #{{donorNumber}}.";
    assert.equal(MergeFieldHelper.resolve(template, { ...person, donorNumber: "1042" }, { name: "Grace" }), "Hi Donald, donor #1042.");
    assert.equal(MergeFieldHelper.resolve(template, person, { name: "Grace" }), "Hi Donald, donor #.");
  });

  it("fills sample gift values in the preview", () => {
    const result = MergeFieldHelper.resolveSample("{{amount}} {{fund}}");
    assert.equal(result, "$50.00 General Fund");
  });

  it("fills a sample donor number in the preview", () => {
    assert.equal(MergeFieldHelper.resolveSample("{{donorNumber}}"), "1042");
  });
});
