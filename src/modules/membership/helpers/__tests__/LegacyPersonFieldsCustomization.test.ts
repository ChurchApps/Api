import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { validateCustomizationManifest, DEFAULT_DISPLAY_FOR_FIELD_TYPE, type CustomizationManifest } from "@churchapps/customizations";
import type { LegacyCustomFieldRow } from "../../../../../tools/migrations/membership/2026-11-28_church_customizations.js";
import { assertObjectContains } from "../../../../__tests__/assertHelpers.js";

mock.module("@churchapps/apihelper", { exports: { BasePermissions: class {}, UniqueIdHelper: { shortId: () => "id" } } });

const { CustomFieldHelper } = await import("../CustomFieldHelper.js");
const {
  LEGACY_FIELD_TYPE_MAP,
  LEGACY_PACK_ID,
  buildLegacyPersonFieldsManifest,
  legacyConfigJson,
  legacyDefinitionConfigJson,
  legacyFieldDefinition,
  legacyPackChoices,
  uniqueKeyName
} = await import("../../../../../tools/migrations/membership/2026-11-28_church_customizations.js");

/** A personFields row as the backfill copies it into customFields. */
const migrate = (legacy: { name: string; fieldType: string; choices?: string; sort?: number }[]): LegacyCustomFieldRow[] => {
  const used = new Set<string>();
  return legacy.map((l) => ({
    keyName: uniqueKeyName(l.name, used),
    name: l.name,
    fieldType: LEGACY_FIELD_TYPE_MAP[l.fieldType] ?? l.fieldType,
    configJson: legacyConfigJson(l.choices),
    sort: l.sort ?? null
  }));
};

const ALL_SIX = migrate([
  { name: "Shirt Size Notes", fieldType: "Textbox", sort: 1 },
  { name: "Years Attending", fieldType: "Whole Number", sort: 2 },
  { name: "Pledge Amount", fieldType: "Decimal", sort: 3 },
  { name: "Baptism Date", fieldType: "Date", sort: 4 },
  { name: "Background Check", fieldType: "Yes/No", sort: 5 },
  { name: "Campus Preference", fieldType: "Multiple Choice", choices: JSON.stringify([{ value: "north", text: "North" }, { value: "south", text: "South" }]), sort: 6 }
]);

describe("legacy-person-fields migration pack", () => {
  it("validates with no errors or warnings across all six legacy field types", () => {
    const manifest = buildLegacyPersonFieldsManifest(ALL_SIX);
    const result = validateCustomizationManifest(manifest);
    assert.deepEqual({ errors: result.errors, warnings: result.warnings }, { errors: [], warnings: [] });
    assert.equal(result.valid, true);
  });

  it("declares each field and places it on the person page and edit form", () => {
    const manifest = buildLegacyPersonFieldsManifest(ALL_SIX) as unknown as CustomizationManifest;
    assertObjectContains(manifest, { engine: 1, id: LEGACY_PACK_ID, name: "Custom Person Fields", description: "Migrated from legacy Person Custom Fields.", version: "1.0.0" });
    assert.deepEqual(manifest.objects.person.fields, [
      { key: "shirt_size_notes", label: "Shirt Size Notes", type: "text", sort: 1 },
      { key: "years_attending", label: "Years Attending", type: "number", sort: 2 },
      { key: "pledge_amount", label: "Pledge Amount", type: "decimal", sort: 3 },
      { key: "baptism_date", label: "Baptism Date", type: "date", sort: 4 },
      { key: "background_check", label: "Background Check", type: "boolean", sort: 5 },
      { key: "campus_preference", label: "Campus Preference", type: "select", choices: [{ value: "north", text: "North" }, { value: "south", text: "South" }], sort: 6 }
    ]);
    assert.deepEqual(manifest.screens["person.overview"].slots["identity.details"], [
      { type: "text", bind: "custom.shirt_size_notes", label: "Shirt Size Notes" },
      { type: "number", bind: "custom.years_attending", label: "Years Attending" },
      { type: "number", bind: "custom.pledge_amount", label: "Pledge Amount" },
      { type: "date", bind: "custom.baptism_date", label: "Baptism Date" },
      { type: "boolean", bind: "custom.background_check", label: "Background Check" },
      { type: "text", bind: "custom.campus_preference", label: "Campus Preference" }
    ]);
    const grid = { xs: 12, sm: 6 };
    assert.deepEqual(manifest.screens["person.edit"].slots["custom.sections"], [
      { input: "text", bind: "custom.shirt_size_notes", grid },
      { input: "number", bind: "custom.years_attending", grid },
      { input: "decimal", bind: "custom.pledge_amount", grid },
      { input: "date", bind: "custom.baptism_date", grid },
      { input: "yesNo", bind: "custom.background_check", grid },
      { input: "select", bind: "custom.campus_preference", grid }
    ]);
  });

  it("display widgets agree with the package defaults for the non-text types", () => {
    for (const t of ["number", "decimal", "date", "boolean"] as const) {
      const [row] = migrate([{ name: "F", fieldType: Object.keys(LEGACY_FIELD_TYPE_MAP).find((k) => LEGACY_FIELD_TYPE_MAP[k] === t)! }]);
      assert.equal(buildLegacyPersonFieldsManifest([row]).screens["person.overview"].slots["identity.details"][0].type, DEFAULT_DISPLAY_FOR_FIELD_TYPE[t]);
    }
  });

  it("stores the configJson publishing would, so the first field sync is a no-op", () => {
    for (const row of ALL_SIX) {
      const def = legacyFieldDefinition(row, 0);
      assert.equal(legacyDefinitionConfigJson(def), CustomFieldHelper.configFromDefinition(def as never));
    }
  });

  it("keeps odd legacy data valid: blank/duplicate choices, plain-text choices, no choices, unknown types, blank names", () => {
    const rows = migrate([
      { name: "Messy", fieldType: "Multiple Choice", choices: JSON.stringify([{ value: "a", text: "A" }, { value: "", text: "" }, { value: "a", text: "Again" }, "b", { text: "Only Text" }, null]) },
      { name: "Plain", fieldType: "Multiple Choice", choices: "Red, Green\nBlue,,Red" },
      { name: "Empty Choice", fieldType: "Multiple Choice" },
      { name: "Phone", fieldType: "Phone Number" },
      { name: "   ", fieldType: "Textbox" },
      { name: "Constructor", fieldType: "Textbox" }
    ]);
    const manifest = buildLegacyPersonFieldsManifest(rows);
    const result = validateCustomizationManifest(manifest);
    assert.deepEqual({ errors: result.errors, warnings: result.warnings }, { errors: [], warnings: [] });
    const fields = manifest.objects.person.fields;
    assert.deepEqual(fields[0].choices, [{ value: "a", text: "A" }, "b", { value: "Only Text", text: "Only Text" }]);
    assert.deepEqual(fields[1].choices, ["Red", "Green", "Blue"]);
    assert.deepEqual(fields.slice(2).map((f) => f.type), ["text", "text", "text", "text"]);
    assert.equal(fields[4].label, "Untitled Field");
    assert.equal(fields[5].key, "constructor_field");
    assert.deepEqual(fields.map((f) => f.sort), [0, 1, 2, 3, 4, 5]);
  });

  it("reads choices from config.choices or legacyChoices text", () => {
    assert.deepEqual(legacyPackChoices(null), []);
    assert.deepEqual(legacyPackChoices("not json"), []);
    assert.deepEqual(legacyPackChoices(JSON.stringify({ choices: [1, 2] })), ["1", "2"]);
    assert.deepEqual(legacyPackChoices(JSON.stringify({ legacyChoices: "x\r\ny" })), ["x", "y"]);
  });
});
