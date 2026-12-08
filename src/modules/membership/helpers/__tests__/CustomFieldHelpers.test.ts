import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { LEGACY_PERSON_FIELD_TYPE_MAP, OBJECT_TYPES, ENTITY_TYPES } from "@churchapps/customizations";

mock.module("@churchapps/apihelper", { exports: { BasePermissions: class {}, UniqueIdHelper: {} } });

const { CustomFieldHelper } = await import("../CustomFieldHelper.js");
const { CustomFieldPermissionHelper, ENTITY_PERMISSIONS } = await import("../CustomFieldPermissionHelper.js");
const { LEGACY_FIELD_TYPE_MAP, legacyConfigJson, uniqueKeyName } = await import("../../../../../tools/migrations/membership/2026-11-28_church_customizations.js");

const user = (perms: string[]) => ({ checkAccess: (p: { apiName?: string; contentType: string; action: string }) => perms.includes(`${p.apiName ? p.apiName + "_" : ""}${p.contentType}__${p.action}`) }) as never;

describe("CustomFieldPermissionHelper", () => {
  it("default entity permissions match the customizations package", () => {
    for (const t of ENTITY_TYPES) {
      const { view, edit } = OBJECT_TYPES[t].defaultPermissions;
      const parsed = [CustomFieldPermissionHelper.parse(view), CustomFieldPermissionHelper.parse(edit)].map((p) => ({ contentType: p.contentType, action: p.action }));
      assert.deepEqual([ENTITY_PERMISSIONS[t].view, ENTITY_PERMISSIONS[t].edit], parsed);
    }
  });

  it("parses permission strings, including content types with spaces", () => {
    assert.deepEqual(CustomFieldPermissionHelper.parse("MembershipApi.Group Members.View"), { apiName: "MembershipApi", contentType: "Group Members", action: "View" });
    assert.equal(CustomFieldPermissionHelper.parse("People.Edit"), null);
  });

  it("accepts the monolith's bare keys and api-qualified keys, and fails closed on junk", () => {
    assert.equal(CustomFieldPermissionHelper.hasPermission(user(["People__Edit"]), "MembershipApi.People.Edit"), true);
    assert.equal(CustomFieldPermissionHelper.hasPermission(user(["MembershipApi_People__Edit"]), "MembershipApi.People.Edit"), true);
    assert.equal(CustomFieldPermissionHelper.hasPermission(user(["People__View"]), "MembershipApi.People.Edit"), false);
    assert.equal(CustomFieldPermissionHelper.hasPermission(user(["People__Edit"]), "garbage"), false);
    assert.equal(CustomFieldPermissionHelper.hasPermission(user([]), undefined), true);
    assert.equal(CustomFieldPermissionHelper.hasAll(user(["People__Edit"]), ["MembershipApi.People.Edit", "MembershipApi.Roles.Edit"]), false);
  });

  it("field edit needs both the field's view and edit permissions", () => {
    const field = { configJson: JSON.stringify({ permissions: { view: "MembershipApi.People.Edit", edit: "MembershipApi.Roles.Edit" } }) };
    assert.equal(CustomFieldPermissionHelper.canViewField(user(["People__Edit"]), field), true);
    assert.equal(CustomFieldPermissionHelper.canEditField(user(["Roles__Edit"]), field), false);
    assert.equal(CustomFieldPermissionHelper.canEditField(user(["People__Edit", "Roles__Edit"]), field), true);
  });
});

describe("CustomFieldHelper", () => {
  it("slugs keys", () => {
    assert.equal(CustomFieldHelper.slugify("Café Ministry — Notes"), "cafe_ministry_notes");
    assert.equal(CustomFieldHelper.slugify(""), "field");
    assert.equal(CustomFieldHelper.uniqueKey("A", new Set(["a", "a_2"])), "a_3");
  });

  it("validates values by type", () => {
    const v = (fieldType: string, value: unknown, config?: object) => CustomFieldHelper.validateValue({ fieldType, config: config as Record<string, unknown> }, value);
    assert.equal(v("number", "12"), null);
    assert.match(v("number", "1.5"), /whole number/);
    assert.equal(v("decimal", "1.5"), null);
    assert.equal(v("boolean", true), null);
    assert.match(v("boolean", "maybe"), /true or false/);
    assert.equal(v("date", "2026-11-28"), null);
    assert.match(v("date", "soon"), /date/);
    assert.equal(v("select", "B", { choices: ["A", { value: "B", label: "Bee" }] }), null);
    assert.match(v("select", "C", { choices: ["A"] }), /choices/);
    assert.equal(v("multiSelect", ["A"], { choices: ["A", "B"] }), null);
    assert.match(v("multiSelect", "[\"Z\"]", { choices: ["A"] }), /choices/);
    assert.match(v("text", "abc", { validation: { maxLength: 2 } }), /at most 2/);
    assert.equal(v("number", "", {}), null);
  });
});

describe("2026-11-28_church_customizations migration helpers", () => {
  it("uses the same legacy type map as the package", () => {
    assert.deepEqual(LEGACY_FIELD_TYPE_MAP, LEGACY_PERSON_FIELD_TYPE_MAP);
  });

  it("makes unique slugs per church", () => {
    const used = new Set<string>();
    assert.deepEqual([uniqueKeyName("Shirt Size", used), uniqueKeyName("shirt-size", used), uniqueKeyName(null, used), uniqueKeyName("123", used)], ["shirt_size", "shirt_size_2", "field", "f_123"]);
  });

  it("moves legacy choices into configJson", () => {
    assert.equal(legacyConfigJson(null), null);
    assert.deepEqual(JSON.parse(legacyConfigJson("[{\"value\":\"a\",\"text\":\"A\"}]")), { choices: [{ value: "a", text: "A" }] });
    assert.deepEqual(JSON.parse(legacyConfigJson("a,b")), { legacyChoices: "a,b" });
  });
});
