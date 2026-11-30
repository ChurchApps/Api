jest.mock("@churchapps/apihelper", () => ({ BasePermissions: class {} }));

import { LEGACY_PERSON_FIELD_TYPE_MAP, OBJECT_TYPES, ENTITY_TYPES } from "@churchapps/customizations";
import { CustomFieldHelper } from "../CustomFieldHelper";
import { CustomFieldPermissionHelper, ENTITY_PERMISSIONS } from "../CustomFieldPermissionHelper";
import { LEGACY_FIELD_TYPE_MAP, legacyConfigJson, uniqueKeyName } from "../../../../../tools/migrations/membership/2026-11-28_church_customizations";

const user = (perms: string[]) => ({ checkAccess: (p: { apiName?: string; contentType: string; action: string }) => perms.includes(`${p.apiName ? p.apiName + "_" : ""}${p.contentType}__${p.action}`) }) as never;

describe("CustomFieldPermissionHelper", () => {
  it("default entity permissions match the customizations package", () => {
    for (const t of ENTITY_TYPES) {
      const { view, edit } = OBJECT_TYPES[t].defaultPermissions;
      const parsed = [CustomFieldPermissionHelper.parse(view), CustomFieldPermissionHelper.parse(edit)].map((p) => ({ contentType: p.contentType, action: p.action }));
      expect([ENTITY_PERMISSIONS[t].view, ENTITY_PERMISSIONS[t].edit]).toEqual(parsed);
    }
  });

  it("parses permission strings, including content types with spaces", () => {
    expect(CustomFieldPermissionHelper.parse("MembershipApi.Group Members.View")).toEqual({ apiName: "MembershipApi", contentType: "Group Members", action: "View" });
    expect(CustomFieldPermissionHelper.parse("People.Edit")).toBeNull();
  });

  it("accepts the monolith's bare keys and api-qualified keys, and fails closed on junk", () => {
    expect(CustomFieldPermissionHelper.hasPermission(user(["People__Edit"]), "MembershipApi.People.Edit")).toBe(true);
    expect(CustomFieldPermissionHelper.hasPermission(user(["MembershipApi_People__Edit"]), "MembershipApi.People.Edit")).toBe(true);
    expect(CustomFieldPermissionHelper.hasPermission(user(["People__View"]), "MembershipApi.People.Edit")).toBe(false);
    expect(CustomFieldPermissionHelper.hasPermission(user(["People__Edit"]), "garbage")).toBe(false);
    expect(CustomFieldPermissionHelper.hasPermission(user([]), undefined)).toBe(true);
    expect(CustomFieldPermissionHelper.hasAll(user(["People__Edit"]), ["MembershipApi.People.Edit", "MembershipApi.Roles.Edit"])).toBe(false);
  });

  it("field edit needs both the field's view and edit permissions", () => {
    const field = { configJson: JSON.stringify({ permissions: { view: "MembershipApi.People.Edit", edit: "MembershipApi.Roles.Edit" } }) };
    expect(CustomFieldPermissionHelper.canViewField(user(["People__Edit"]), field)).toBe(true);
    expect(CustomFieldPermissionHelper.canEditField(user(["Roles__Edit"]), field)).toBe(false);
    expect(CustomFieldPermissionHelper.canEditField(user(["People__Edit", "Roles__Edit"]), field)).toBe(true);
  });
});

describe("CustomFieldHelper", () => {
  it("slugs keys", () => {
    expect(CustomFieldHelper.slugify("Café Ministry — Notes")).toBe("cafe_ministry_notes");
    expect(CustomFieldHelper.slugify("")).toBe("field");
    expect(CustomFieldHelper.uniqueKey("A", new Set(["a", "a_2"]))).toBe("a_3");
  });

  it("validates values by type", () => {
    const v = (fieldType: string, value: unknown, config?: object) => CustomFieldHelper.validateValue({ fieldType, config: config as Record<string, unknown> }, value);
    expect(v("number", "12")).toBeNull();
    expect(v("number", "1.5")).toMatch(/whole number/);
    expect(v("decimal", "1.5")).toBeNull();
    expect(v("boolean", true)).toBeNull();
    expect(v("boolean", "maybe")).toMatch(/true or false/);
    expect(v("date", "2026-11-28")).toBeNull();
    expect(v("date", "soon")).toMatch(/date/);
    expect(v("select", "B", { choices: ["A", { value: "B", label: "Bee" }] })).toBeNull();
    expect(v("select", "C", { choices: ["A"] })).toMatch(/choices/);
    expect(v("multiSelect", ["A"], { choices: ["A", "B"] })).toBeNull();
    expect(v("multiSelect", "[\"Z\"]", { choices: ["A"] })).toMatch(/choices/);
    expect(v("text", "abc", { validation: { maxLength: 2 } })).toMatch(/at most 2/);
    expect(v("number", "", {})).toBeNull();
  });
});

describe("2026-11-28_church_customizations migration helpers", () => {
  it("uses the same legacy type map as the package", () => {
    expect(LEGACY_FIELD_TYPE_MAP).toEqual(LEGACY_PERSON_FIELD_TYPE_MAP);
  });

  it("makes unique slugs per church", () => {
    const used = new Set<string>();
    expect([uniqueKeyName("Shirt Size", used), uniqueKeyName("shirt-size", used), uniqueKeyName(null, used), uniqueKeyName("123", used)]).toEqual(["shirt_size", "shirt_size_2", "field", "f_123"]);
  });

  it("moves legacy choices into configJson", () => {
    expect(legacyConfigJson(null)).toBeNull();
    expect(JSON.parse(legacyConfigJson("[{\"value\":\"a\",\"text\":\"A\"}]"))).toEqual({ choices: [{ value: "a", text: "A" }] });
    expect(JSON.parse(legacyConfigJson("a,b"))).toEqual({ legacyChoices: "a,b" });
  });
});
