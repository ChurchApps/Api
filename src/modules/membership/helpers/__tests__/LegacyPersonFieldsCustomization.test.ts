jest.mock("@churchapps/apihelper", () => ({ BasePermissions: class {}, UniqueIdHelper: { shortId: () => "id" } }));

import { validateCustomizationManifest, DEFAULT_DISPLAY_FOR_FIELD_TYPE, type CustomizationManifest } from "@churchapps/customizations";
import { CustomFieldHelper } from "../CustomFieldHelper";
import {
  LEGACY_FIELD_TYPE_MAP,
  LEGACY_PACK_ID,
  buildLegacyPersonFieldsManifest,
  legacyConfigJson,
  legacyDefinitionConfigJson,
  legacyFieldDefinition,
  legacyPackChoices,
  uniqueKeyName,
  type LegacyCustomFieldRow
} from "../../../../../tools/migrations/membership/2026-11-28_church_customizations";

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
    expect({ errors: result.errors, warnings: result.warnings }).toEqual({ errors: [], warnings: [] });
    expect(result.valid).toBe(true);
  });

  it("declares each field and places it on the person page and edit form", () => {
    const manifest = buildLegacyPersonFieldsManifest(ALL_SIX) as unknown as CustomizationManifest;
    expect(manifest).toMatchObject({ engine: 1, id: LEGACY_PACK_ID, name: "Custom Person Fields", description: "Migrated from legacy Person Custom Fields.", version: "1.0.0" });
    expect(manifest.objects.person.fields).toEqual([
      { key: "shirt_size_notes", label: "Shirt Size Notes", type: "text", sort: 1 },
      { key: "years_attending", label: "Years Attending", type: "number", sort: 2 },
      { key: "pledge_amount", label: "Pledge Amount", type: "decimal", sort: 3 },
      { key: "baptism_date", label: "Baptism Date", type: "date", sort: 4 },
      { key: "background_check", label: "Background Check", type: "boolean", sort: 5 },
      { key: "campus_preference", label: "Campus Preference", type: "select", choices: [{ value: "north", text: "North" }, { value: "south", text: "South" }], sort: 6 }
    ]);
    expect(manifest.screens["person.overview"].slots["identity.details"]).toEqual([
      { type: "text", bind: "custom.shirt_size_notes", label: "Shirt Size Notes" },
      { type: "number", bind: "custom.years_attending", label: "Years Attending" },
      { type: "number", bind: "custom.pledge_amount", label: "Pledge Amount" },
      { type: "date", bind: "custom.baptism_date", label: "Baptism Date" },
      { type: "boolean", bind: "custom.background_check", label: "Background Check" },
      { type: "text", bind: "custom.campus_preference", label: "Campus Preference" }
    ]);
    const grid = { xs: 12, sm: 6 };
    expect(manifest.screens["person.edit"].slots["custom.sections"]).toEqual([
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
      expect(buildLegacyPersonFieldsManifest([row]).screens["person.overview"].slots["identity.details"][0].type).toBe(DEFAULT_DISPLAY_FOR_FIELD_TYPE[t]);
    }
  });

  it("stores the configJson publishing would, so the first field sync is a no-op", () => {
    for (const row of ALL_SIX) {
      const def = legacyFieldDefinition(row, 0);
      expect(legacyDefinitionConfigJson(def)).toBe(CustomFieldHelper.configFromDefinition(def as never));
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
    expect({ errors: result.errors, warnings: result.warnings }).toEqual({ errors: [], warnings: [] });
    const fields = manifest.objects.person.fields;
    expect(fields[0].choices).toEqual([{ value: "a", text: "A" }, "b", { value: "Only Text", text: "Only Text" }]);
    expect(fields[1].choices).toEqual(["Red", "Green", "Blue"]);
    expect(fields.slice(2).map((f) => f.type)).toEqual(["text", "text", "text", "text"]);
    expect(fields[4].label).toBe("Untitled Field");
    expect(fields[5].key).toBe("constructor_field");
    expect(fields.map((f) => f.sort)).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it("reads choices from config.choices or legacyChoices text", () => {
    expect(legacyPackChoices(null)).toEqual([]);
    expect(legacyPackChoices("not json")).toEqual([]);
    expect(legacyPackChoices(JSON.stringify({ choices: [1, 2] }))).toEqual(["1", "2"]);
    expect(legacyPackChoices(JSON.stringify({ legacyChoices: "x\r\ny" }))).toEqual(["x", "y"]);
  });
});
