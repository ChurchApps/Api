import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { canViewPage } from "../PageVisibilityHelper.js";

const page = (visibility?: string, groupIds?: string) => ({ churchId: "C1", visibility, groupIds });

describe("canViewPage", () => {
  it("everyone (default) is public to anonymous callers", () => {
    assert.equal(canViewPage(page(), null), true);
    assert.equal(canViewPage(page("everyone"), null), true);
    assert.equal(canViewPage({ churchId: "C1" }, null), true);
  });

  it("non-public pages are restricted for anonymous callers", () => {
    assert.equal(canViewPage(page("members"), null), false);
    assert.equal(canViewPage(page("groups", '["G1"]'), null), false);
  });

  it("members requires member or staff status in the same church", () => {
    assert.equal(canViewPage(page("members"), { churchId: "C1", personId: "P1", membershipStatus: "Member" }), true);
    assert.equal(canViewPage(page("members"), { churchId: "C1", personId: "P1", membershipStatus: "Staff" }), true);
    assert.equal(canViewPage(page("members"), { churchId: "C1", personId: "P1", membershipStatus: "Visitor" }), false);
    assert.equal(canViewPage(page("members"), { churchId: "C1", personId: "P1" }), false);
  });

  it("blocks users authenticated into a different church", () => {
    assert.equal(canViewPage(page("members"), { churchId: "OTHER", personId: "P1" }), false);
    assert.equal(canViewPage(page("groups", '["G1"]'), { churchId: "OTHER", personId: "P1", groupIds: ["G1"] }), false);
  });

  it("groups requires membership in one of the page's groups", () => {
    assert.equal(canViewPage(page("groups", '["G1","G2"]'), { churchId: "C1", groupIds: ["G2"] }), true);
    assert.equal(canViewPage(page("groups", '["G1","G2"]'), { churchId: "C1", groupIds: ["G9"] }), false);
    assert.equal(canViewPage(page("groups"), { churchId: "C1", groupIds: ["G1"] }), false);
    assert.equal(canViewPage(page("groups", "not-json"), { churchId: "C1", groupIds: ["G1"] }), false);
  });

  it("staff requires staff membership status", () => {
    assert.equal(canViewPage(page("staff"), { churchId: "C1", membershipStatus: "Staff" }), true);
    assert.equal(canViewPage(page("staff"), { churchId: "C1", membershipStatus: "Member" }), false);
  });

  it("visitors requires a personId", () => {
    assert.equal(canViewPage(page("visitors"), { churchId: "C1", personId: "P1" }), true);
    assert.equal(canViewPage(page("visitors"), { churchId: "C1" }), false);
  });
});
