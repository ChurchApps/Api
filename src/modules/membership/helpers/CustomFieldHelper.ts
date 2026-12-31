import { FORBIDDEN_KEYS, isSafeActionUrl, validateCustomizationManifest, type CustomFieldDefinition } from "@churchapps/customizations";
import { CustomField } from "../models/index.js";

export const CUSTOM_FIELD_KEY_PATTERN = /^[a-z][a-z0-9_]*$/;
/** Ids of people, groups, funds and other records a *Ref field can point at. */
export const ENTITY_ID_PATTERN = /^[A-Za-z0-9_-]{1,36}$/;
const KEY_MAX = 100;
// customFieldValues.value is TEXT (64 KB); keep well inside it.
const MAX_VALUE_LENGTH = 10000;
/** Keys a field's config may carry (legacyChoices is the raw text of a migrated person field's choices). */
export const CONFIG_KEYS = [
  "choices", "validation", "permissions", "defaultValue", "placeholder", "helperText", "required", "memberApp", "legacyChoices"
];
// Field types the member app's profile page doesn't draw.
const MEMBER_APP_UNSUPPORTED_TYPES = new Set(["personRef", "groupRef", "fundRef", "file"]);
const REF_TYPES = new Set(["personRef", "groupRef", "fundRef"]);

export class CustomFieldHelper {
  /** A /^[a-z][a-z0-9_]*$/ slug from any text ("Baptism Date" → "baptism_date"). */
  public static slugify(text: string | null | undefined): string {
    let base = String(text ?? "")
      .normalize("NFKD")
      .replace(/[̀-ͯ]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "");
    if (!base) base = "field";
    if (!/^[a-z]/.test(base)) base = "f_" + base;
    base = base.slice(0, KEY_MAX - 5).replace(/_+$/, "");
    // Reserved object keys (manifests reject them); same suffix the migration uses.
    if (FORBIDDEN_KEYS.has(base)) base = `${base}_field`;
    return base;
  }

  /** The slug, suffixed _2, _3… until it isn't in `used`. */
  public static uniqueKey(text: string | null | undefined, used: Set<string>): string {
    const base = CustomFieldHelper.slugify(text);
    let key = base;
    for (let n = 2; used.has(key); n++) key = `${base}_${n}`;
    return key;
  }

  public static isValidKey(key: unknown): key is string {
    return typeof key === "string" && key.length <= KEY_MAX && CUSTOM_FIELD_KEY_PATTERN.test(key) && !FORBIDDEN_KEYS.has(key);
  }

  /**
   * Problems with a field's config (choices, validation incl. regex backtracking risk, permissions, defaultValue,
   * placeholder, helperText, required), checked by the same rules a manifest field definition must pass.
   */
  public static validateConfig(fieldType: string, config: Record<string, unknown>): string[] {
    const errors: string[] = [];
    for (const k of Object.keys(config)) if (!CONFIG_KEYS.includes(k)) errors.push(`config.${k} is not a field setting`);
    if (config.legacyChoices !== undefined && typeof config.legacyChoices !== "string") errors.push("config.legacyChoices must be text");
    if (errors.length) return errors;
    const def: Record<string, unknown> = { key: "f", label: "f", type: fieldType };
    for (const k of CONFIG_KEYS) if (k !== "legacyChoices" && config[k] !== undefined) def[k] = config[k];
    const prefix = "objects.person.fields[0]";
    const result = validateCustomizationManifest({ engine: 1, id: "f", name: "f", objects: { person: { fields: [def] } } });
    for (const e of result.errors) {
      if (!e.path.startsWith(prefix + ".")) continue;
      const rest = e.path.slice(prefix.length + 1);
      // A select may be created before its choices are entered.
      if (rest === "choices" && config.choices === undefined) continue;
      errors.push(`config.${rest} ${e.message}`);
    }
    return errors;
  }

  public static parseConfig(configJson: string | null | undefined): Record<string, unknown> | null {
    if (!configJson) return null;
    try {
      const parsed = JSON.parse(configJson);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  /** configJson for a manifest field definition: everything but key/label/type/sort. */
  public static configFromDefinition(def: CustomFieldDefinition): string | null {
    const config: Record<string, unknown> = {};
    for (const k of ["choices", "placeholder", "helperText", "defaultValue", "required", "validation", "permissions"] as const) {
      if (def[k] !== undefined) config[k] = def[k];
    }
    // Cast until @churchapps/customizations is bumped to the release that types it.
    const { memberApp } = def as { memberApp?: unknown };
    if (memberApp !== undefined) config.memberApp = memberApp;
    return Object.keys(config).length ? JSON.stringify(config) : null;
  }

  /** Values are stored as text: strings as-is, everything else as JSON (numbers/booleans become "5"/"true"). */
  public static valueToText(value: unknown): string | null {
    if (value === null || value === undefined) return null;
    if (typeof value === "string") return value;
    if (typeof value === "number" || typeof value === "boolean") return String(value);
    return JSON.stringify(value);
  }

  public static isBlank(value: unknown): boolean {
    return value === null || value === undefined || value === "";
  }

  private static choiceValues(config: Record<string, unknown> | null): string[] | null {
    if (!config || !Array.isArray(config.choices) || config.choices.length === 0) return null;
    return config.choices.map((c: unknown) => (typeof c === "string" ? c : String((c as { value?: unknown })?.value ?? "")));
  }

  /** A message when a (non-blank) value doesn't fit the field's type, choices or validation; null when it's fine. */
  public static validateValue(field: CustomField, value: unknown): string | null {
    if (CustomFieldHelper.isBlank(value)) return null;
    const text = CustomFieldHelper.valueToText(value);
    if (text.length > MAX_VALUE_LENGTH) return `is longer than ${MAX_VALUE_LENGTH} characters`;
    const config = field.config ?? CustomFieldHelper.parseConfig(field.configJson);
    const validation = (config?.validation && typeof config.validation === "object" ? config.validation : {}) as { min?: number; max?: number; minLength?: number; maxLength?: number };
    switch (field.fieldType) {
      case "number":
      case "rating":
        if (!/^-?\d+$/.test(text.trim())) return "must be a whole number";
        break;
      case "decimal":
      case "currency":
        if (text.trim() === "" || !Number.isFinite(Number(text))) return "must be a number";
        break;
      case "boolean":
        if (!["true", "false", "1", "0"].includes(text.toLowerCase())) return "must be true or false";
        break;
      case "date":
      case "dateTime":
        if (Number.isNaN(Date.parse(text))) return "must be a date";
        break;
      case "email":
        if (!/^[^\s@]+@[^\s@]+$/.test(text)) return "must be an email address";
        break;
      case "select": {
        const choices = CustomFieldHelper.choiceValues(config);
        if (choices && !choices.includes(text)) return "is not one of the field's choices";
        break;
      }
      case "url":
      case "file": {
        // Rendered as links: only https:// or an in-app /path, never javascript:, data:, //host or backslashes.
        const trimmed = text.trim();
        if (!(trimmed.startsWith("/") || /^https:\/\//i.test(trimmed)) || !isSafeActionUrl(trimmed).safe) return "must be an https:// link or an in-app /path";
        break;
      }
      case "multiSelect": {
        let selected: unknown = value;
        if (typeof value === "string") { try { selected = JSON.parse(value); } catch { selected = null; } }
        if (!Array.isArray(selected)) return "must be a list of choices";
        const choices = CustomFieldHelper.choiceValues(config);
        if (choices && selected.some((s) => !choices.includes(String(s)))) return "contains a value that is not one of the field's choices";
        break;
      }
    }
    if (REF_TYPES.has(field.fieldType) && !ENTITY_ID_PATTERN.test(text)) return "must be a record id";
    if (["number", "rating", "decimal", "currency"].includes(field.fieldType)) {
      const n = Number(text);
      if (typeof validation.min === "number" && n < validation.min) return `must be at least ${validation.min}`;
      if (typeof validation.max === "number" && n > validation.max) return `must be at most ${validation.max}`;
    } else {
      if (typeof validation.minLength === "number" && text.length < validation.minLength) return `must be at least ${validation.minLength} characters`;
      if (typeof validation.maxLength === "number" && text.length > validation.maxLength) return `must be at most ${validation.maxLength} characters`;
    }
    return null;
  }

  public static fieldPermissions(field: CustomField): { view?: string; edit?: string } {
    const config = field.config ?? CustomFieldHelper.parseConfig(field.configJson);
    const perms = config?.permissions;
    if (!perms || typeof perms !== "object") return {};
    const { view, edit } = perms as { view?: unknown; edit?: unknown };
    return { view: typeof view === "string" ? view : undefined, edit: typeof edit === "string" ? edit : undefined };
  }

  /**
   * Whether a member sees ("view") or can also change ("edit") this field on their own profile in the member app;
   * null when the church hasn't marked it. The mark is its own grant: config.permissions only governs staff.
   */
  public static memberAppMode(field: CustomField): "view" | "edit" | null {
    if (field.entityType !== "person" || field.archived || MEMBER_APP_UNSUPPORTED_TYPES.has(field.fieldType)) return null;
    const config = field.config ?? CustomFieldHelper.parseConfig(field.configJson);
    return config?.memberApp === "view" || config?.memberApp === "edit" ? config.memberApp : null;
  }
}
