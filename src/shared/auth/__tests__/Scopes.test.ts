import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { filterPermissionsByScopes, parseScopes, listAllScopes } from "../Scopes.js";

// A representative full permission set, in the on-token string format
// `[apiName_]contentType_<contentId>_action`.
const fullSet = [
  "People__View",
  "People__View Members",
  "People__Edit",
  "Group Members__View",
  "Groups__Edit",
  "Donations__View",
  "Donations__View Summary",
  "Donations__Edit",
  "Attendance__View Summary",
  "Content__Edit",
  "Tasks__View",
  "Tasks__Edit",
  "Tasks__Admin",
  "Server__Admin",
  "MembershipApi_People__View", // reporting-style, apiName-prefixed
  "Groups_abc12345678_Edit" // a content-id-scoped permission
];

describe("filterPermissionsByScopes", () => {
  it("returns the set unchanged when no scopes are given (full access)", () => {
    assert.deepEqual(filterPermissionsByScopes(fullSet, []), fullSet);
  });

  it("keeps only people-read permissions for people:read", () => {
    const result = filterPermissionsByScopes(fullSet, ["people:read"]);
    assert.ok(result.includes("People__View"));
    assert.ok(result.includes("People__View Members"));
    assert.ok(result.includes("Group Members__View"));
    assert.ok(result.includes("MembershipApi_People__View")); // apiName ignored when matching
    assert.ok(!result.includes("People__Edit"));
    assert.ok(!result.includes("Donations__View"));
    assert.ok(!result.includes("Server__Admin"));
  });

  it("write implies read — donations:write includes donation reads", () => {
    const result = filterPermissionsByScopes(fullSet, ["donations:write"]);
    assert.ok(result.includes("Donations__Edit"));
    assert.ok(result.includes("Donations__View"));
    assert.ok(result.includes("Donations__View Summary"));
    assert.ok(!result.includes("People__Edit"));
  });

  it("matches content-id-scoped permissions, ignoring the id segment", () => {
    const result = filterPermissionsByScopes(fullSet, ["groups:write"]);
    assert.ok(result.includes("Groups__Edit"));
    assert.ok(result.includes("Groups_abc12345678_Edit"));
  });

  it("returns nothing for an unknown scope", () => {
    assert.deepEqual(filterPermissionsByScopes(fullSet, ["banana"]), []);
  });

  it("plans scope (FreeShow) grants content edit without escalating", () => {
    const result = filterPermissionsByScopes(fullSet, ["plans"]);
    assert.notDeepEqual(result, []); // regression: unknown scope used to strip every permission
    assert.ok(result.includes("Content__Edit")); // cloud-backup upload + song import
    assert.ok(result.includes("Group Members__View"));
    assert.ok(!result.includes("Donations__Edit"));
    assert.ok(!result.includes("Server__Admin"));
  });

  it("workflows:read keeps Tasks view only", () => {
    const result = filterPermissionsByScopes(fullSet, ["workflows:read"]);
    assert.deepEqual(result, ["Tasks__View"]);
  });

  it("workflows:write keeps all Tasks permissions without escalating", () => {
    const result = filterPermissionsByScopes(fullSet, ["workflows:write"]);
    assert.deepEqual(result, ["Tasks__View", "Tasks__Edit", "Tasks__Admin"]);
    assert.ok(!result.includes("Server__Admin"));
  });

  it("lists the workflows scopes", () => {
    const all = listAllScopes();
    for (const s of ["workflows:read", "workflows:write"]) assert.ok(all.includes(s), `missing ${s}`);
  });

  it("existing scopes do not grant Tasks permissions", () => {
    listAllScopes().filter((s) => !s.startsWith("workflows:")).forEach((scope) => {
      assert.equal(filterPermissionsByScopes(fullSet, [scope]).some((p) => p.startsWith("Tasks_")), false);
    });
  });

  it("never includes server admin via any scope", () => {
    listAllScopes().forEach((scope) => {
      assert.ok(!filterPermissionsByScopes(fullSet, [scope]).includes("Server__Admin"));
    });
  });
});

describe("parseScopes", () => {
  it("splits on whitespace and commas, trims, and dedupes", () => {
    assert.deepEqual(parseScopes("people:read  donations:read,people:read"), ["people:read", "donations:read"]);
  });

  it("returns an empty array for empty/absent input", () => {
    assert.deepEqual(parseScopes(""), []);
    assert.deepEqual(parseScopes(undefined), []);
    assert.deepEqual(parseScopes(null), []);
  });
});
