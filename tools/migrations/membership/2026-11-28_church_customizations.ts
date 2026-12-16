import { type Kysely, sql } from "kysely";
import { UniqueIdHelper } from "@churchapps/apihelper";

// Generalized custom fields (customFields + customFieldValues on any entityType) and versioned
// church customization manifests (churchCustomizations). Existing personFields/personFieldValues
// are copied in as entityType = 'person' so /membership/personfields keeps working on the new tables.
// Each church's copied fields then become a "legacy-person-fields" customization pack that places them on
// the person page and edit form, the way Settings → Custom Fields used to show them.
// The legacy tables are left in place, untouched.

// Frozen copy of LEGACY_PERSON_FIELD_TYPE_MAP from @churchapps/customizations as of this migration.
// Migrations must not change behaviour when the package evolves; a test checks the two still agree.
export const LEGACY_FIELD_TYPE_MAP: Record<string, string> = {
  "Textbox": "text",
  "Whole Number": "number",
  "Decimal": "decimal",
  "Date": "date",
  "Yes/No": "boolean",
  "Multiple Choice": "select"
};

const KEY_MAX = 100;
const RESERVED_KEYS = new Set(["prototype", "constructor"]);

async function tableExists(db: Kysely<any>, table: string): Promise<boolean> {
  const result = await sql<{ count: number }>`
    SELECT COUNT(*) as count
    FROM information_schema.TABLES
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ${table}
  `.execute(db);
  return Number((result.rows[0] as any)?.count ?? 0) > 0;
}

/** A /^[a-z][a-z0-9_]*$/ slug from a display name, unique within `used` (which it adds to). */
export function uniqueKeyName(name: string | null | undefined, used: Set<string>): string {
  let base = String(name ?? "")
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (!base) base = "field";
  if (!/^[a-z]/.test(base)) base = "f_" + base;
  base = base.slice(0, KEY_MAX - 5).replace(/_+$/, "");
  // Manifests reject these keys, which would make the church's legacy-person-fields pack invalid.
  if (RESERVED_KEYS.has(base)) base = `${base}_field`;
  let key = base;
  for (let n = 2; used.has(key); n++) key = `${base}_${n}`;
  used.add(key);
  return key;
}

/** Legacy choices are an opaque JSON string; keep the parsed array, or the raw text when it isn't JSON. */
export function legacyConfigJson(choices: string | null | undefined): string | null {
  if (choices === null || choices === undefined || choices === "") return null;
  try {
    const parsed = JSON.parse(choices);
    if (Array.isArray(parsed)) return JSON.stringify({ choices: parsed });
  } catch { /* not JSON; keep it verbatim below */ }
  return JSON.stringify({ legacyChoices: choices });
}

async function createTables(db: Kysely<any>) {
  if (!(await tableExists(db, "customFields"))) {
    await db.schema
      .createTable("customFields")
      .ifNotExists()
      .addColumn("id", sql`varchar(36)`, (col) => col.notNull().primaryKey())
      .addColumn("churchId", sql`varchar(36)`, (col) => col.notNull())
      .addColumn("entityType", sql`varchar(50)`, (col) => col.notNull())
      .addColumn("keyName", sql`varchar(100)`, (col) => col.notNull())
      .addColumn("name", sql`varchar(100)`, (col) => col.notNull())
      .addColumn("fieldType", sql`varchar(50)`, (col) => col.notNull())
      .addColumn("configJson", sql`text`)
      .addColumn("source", sql`varchar(20)`, (col) => col.notNull().defaultTo("ui"))
      .addColumn("packId", sql`varchar(100)`)
      .addColumn("archived", sql`bit(1)`, (col) => col.notNull().defaultTo(sql`b'0'`))
      .addColumn("sort", sql`int`, (col) => col.notNull().defaultTo(0))
      .modifyEnd(sql`ENGINE=InnoDB`)
      .execute();
    // Also serves (churchId) and (churchId, entityType) lookups, so no separate prefix index.
    await db.schema.createIndex("idx_customFields_church_entity_key").on("customFields").columns(["churchId", "entityType", "keyName"]).unique().execute();
  }

  if (!(await tableExists(db, "customFieldValues"))) {
    await db.schema
      .createTable("customFieldValues")
      .ifNotExists()
      .addColumn("id", sql`varchar(36)`, (col) => col.notNull().primaryKey())
      .addColumn("churchId", sql`varchar(36)`, (col) => col.notNull())
      .addColumn("entityType", sql`varchar(50)`, (col) => col.notNull())
      .addColumn("entityId", sql`varchar(36)`, (col) => col.notNull())
      .addColumn("fieldId", sql`varchar(36)`, (col) => col.notNull())
      .addColumn("fieldKey", sql`varchar(100)`, (col) => col.notNull())
      .addColumn("value", sql`text`)
      .modifyEnd(sql`ENGINE=InnoDB`)
      .execute();
    // The unique key also serves per-entity loads (churchId, entityType, entityId).
    await db.schema.createIndex("idx_customFieldValues_unique").on("customFieldValues").columns(["churchId", "entityType", "entityId", "fieldId"]).unique().execute();
    // Per-field reads and deletes (list rules, field delete, key rename) without scanning the church's values.
    await db.schema.createIndex("idx_customFieldValues_field").on("customFieldValues").columns(["churchId", "entityType", "fieldId"]).execute();
    // Table columns: values for a page of entities, narrowed to the columns' keys.
    await db.schema.createIndex("idx_customFieldValues_key").on("customFieldValues").columns(["churchId", "entityType", "fieldKey", "entityId"]).execute();
  }

  if (!(await tableExists(db, "churchCustomizations"))) {
    await db.schema
      .createTable("churchCustomizations")
      .ifNotExists()
      .addColumn("id", sql`varchar(36)`, (col) => col.notNull().primaryKey())
      .addColumn("churchId", sql`varchar(36)`, (col) => col.notNull())
      .addColumn("packId", sql`varchar(100)`, (col) => col.notNull())
      .addColumn("name", sql`varchar(150)`, (col) => col.notNull())
      .addColumn("status", sql`varchar(20)`, (col) => col.notNull().defaultTo("published"))
      .addColumn("version", sql`int`, (col) => col.notNull().defaultTo(1))
      .addColumn("manifestJson", sql`mediumtext`, (col) => col.notNull())
      .addColumn("enabled", sql`bit(1)`, (col) => col.notNull().defaultTo(sql`b'1'`))
      .addColumn("sort", sql`int`, (col) => col.notNull().defaultTo(0))
      .addColumn("updatedBy", sql`varchar(36)`)
      .addColumn("updatedAt", sql`datetime`)
      .modifyEnd(sql`ENGINE=InnoDB`)
      .execute();
    // Unique, so two concurrent publishes of a pack can't both take the same version.
    await db.schema.createIndex("idx_churchCustomizations_pack").on("churchCustomizations").columns(["churchId", "packId", "version"]).unique().execute();
    await db.schema.createIndex("idx_churchCustomizations_active").on("churchCustomizations").columns(["churchId", "status", "enabled"]).execute();
  }
}

interface IndexSpec { table: string; name: string; columns: string[]; unique?: boolean }

// Final index layout. createTables builds it on new tables; ensureIndexes brings tables an earlier run of this
// migration created (with the old layout) into line, so both end up identical.
const INDEXES: IndexSpec[] = [
  { table: "customFields", name: "idx_customFields_church_entity_key", columns: ["churchId", "entityType", "keyName"], unique: true },
  { table: "customFieldValues", name: "idx_customFieldValues_unique", columns: ["churchId", "entityType", "entityId", "fieldId"], unique: true },
  { table: "customFieldValues", name: "idx_customFieldValues_field", columns: ["churchId", "entityType", "fieldId"] },
  { table: "customFieldValues", name: "idx_customFieldValues_key", columns: ["churchId", "entityType", "fieldKey", "entityId"] },
  { table: "churchCustomizations", name: "idx_churchCustomizations_pack", columns: ["churchId", "packId", "version"], unique: true },
  { table: "churchCustomizations", name: "idx_churchCustomizations_active", columns: ["churchId", "status", "enabled"] }
];
const REDUNDANT_INDEXES = [
  { table: "customFields", name: "idx_customFields_church_entity" },
  { table: "customFieldValues", name: "idx_customFieldValues_entity" }
];

async function ensureIndexes(db: Kysely<any>) {
  const rows = await sql<{ t: string; i: string; cs: string; nonUnique: number }>`
    SELECT TABLE_NAME AS t, INDEX_NAME AS i, GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX) AS cs, MAX(NON_UNIQUE) AS nonUnique
    FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('customFields', 'customFieldValues', 'churchCustomizations')
    GROUP BY TABLE_NAME, INDEX_NAME
  `.execute(db);
  const existing = new Map(rows.rows.map((r) => [`${r.t.toLowerCase()}.${r.i}`, { columns: String(r.cs), unique: Number(r.nonUnique) === 0 }]));
  for (const spec of INDEXES) {
    const current = existing.get(`${spec.table.toLowerCase()}.${spec.name}`);
    if (current && current.columns === spec.columns.join(",") && current.unique === !!spec.unique) continue;
    if (current) await db.schema.dropIndex(spec.name).on(spec.table).execute();
    let create = db.schema.createIndex(spec.name).on(spec.table).columns(spec.columns);
    if (spec.unique) create = create.unique();
    await create.execute();
  }
  for (const r of REDUNDANT_INDEXES) {
    if (existing.has(`${r.table.toLowerCase()}.${r.name}`)) await db.schema.dropIndex(r.name).on(r.table).execute();
  }
}

async function backfillPersonFields(db: Kysely<any>) {
  if (!(await tableExists(db, "personFields"))) return;
  const pending = await sql<{ id: string; churchId: string; name: string | null; fieldType: string | null; choices: string | null; sort: number | null }>`
    SELECT pf.id, pf.churchId, pf.name, pf.fieldType, pf.choices, pf.sort
    FROM personFields pf
    WHERE pf.churchId IS NOT NULL AND pf.churchId <> ''
      AND NOT EXISTS (SELECT 1 FROM customFields cf WHERE cf.id = pf.id)
    ORDER BY pf.churchId, pf.sort, pf.name, pf.id
  `.execute(db);
  if (pending.rows.length === 0) return;

  const churchIds = [...new Set(pending.rows.map((r) => r.churchId))];
  const used = new Map<string, Set<string>>();
  for (let i = 0; i < churchIds.length; i += 500) {
    const chunk = churchIds.slice(i, i + 500);
    const existing = await db.selectFrom("customFields").select(["churchId", "keyName"])
      .where("entityType", "=", "person").where("churchId", "in", chunk).execute();
    for (const e of existing as { churchId: string; keyName: string }[]) {
      if (!used.has(e.churchId)) used.set(e.churchId, new Set());
      used.get(e.churchId).add(e.keyName);
    }
  }

  const rows = pending.rows.map((r) => {
    if (!used.has(r.churchId)) used.set(r.churchId, new Set());
    const legacyType = r.fieldType || "Textbox";
    return {
      id: r.id,
      churchId: r.churchId,
      entityType: "person",
      keyName: uniqueKeyName(r.name, used.get(r.churchId)),
      name: (r.name || "Untitled Field").slice(0, 100),
      fieldType: LEGACY_FIELD_TYPE_MAP[legacyType] ?? legacyType,
      configJson: legacyConfigJson(r.choices),
      source: "legacy",
      packId: null as string | null,
      archived: false,
      sort: r.sort ?? 0
    };
  });
  for (let i = 0; i < rows.length; i += 200) await db.insertInto("customFields").values(rows.slice(i, i + 200)).execute();
}

const VALUE_CHUNK = 10000;

async function backfillPersonFieldValues(db: Kysely<any>) {
  if (!(await tableExists(db, "personFieldValues"))) return;
  // Walk personFieldValues by primary key in chunks so a large church never builds one huge sort or undo log.
  // INSERT IGNORE skips legacy duplicates of the same (person, field) and rows already copied (same id).
  let cursor = "";
  for (;;) {
    const chunk = await sql<{ id: string }>`
      SELECT id FROM personFieldValues WHERE id > ${cursor} ORDER BY id LIMIT ${VALUE_CHUNK}
    `.execute(db);
    if (chunk.rows.length === 0) break;
    const last = chunk.rows[chunk.rows.length - 1].id;
    await sql`
      INSERT IGNORE INTO customFieldValues (id, churchId, entityType, entityId, fieldId, fieldKey, value)
      SELECT pfv.id, pfv.churchId, 'person', pfv.personId, pfv.fieldId, cf.keyName, pfv.value
      FROM personFieldValues pfv
      INNER JOIN customFields cf ON cf.id = pfv.fieldId AND cf.churchId = pfv.churchId AND cf.entityType = 'person'
      WHERE pfv.id > ${cursor} AND pfv.id <= ${last}
        AND pfv.personId IS NOT NULL AND pfv.personId <> ''
        AND pfv.value IS NOT NULL AND pfv.value <> ''
    `.execute(db);
    if (chunk.rows.length < VALUE_CHUNK) break;
    cursor = last;
  }
}

// --- legacy-person-fields pack ---------------------------------------------------------------------------

export const LEGACY_PACK_ID = "legacy-person-fields";
const LEGACY_PACK_NAME = "Custom Person Fields";

// Frozen subsets of DEFAULT_DISPLAY_FOR_FIELD_TYPE / input defaults for the six legacy types; anything else is text.
// Yes/No keeps the yes/no picker the old form used rather than the package's default switch.
export const LEGACY_DISPLAY_FOR_TYPE: Record<string, string> = { date: "date", boolean: "boolean", number: "number", decimal: "number" };
export const LEGACY_INPUT_FOR_TYPE: Record<string, string> = { date: "date", boolean: "yesNo", select: "select", number: "number", decimal: "decimal" };
const LEGACY_ENGINE_TYPES = new Set(Object.values(LEGACY_FIELD_TYPE_MAP));

/** A migrated person field as stored in customFields. */
export interface LegacyCustomFieldRow {
  id?: string;
  keyName: string;
  name: string | null;
  fieldType: string | null;
  configJson: string | null;
  sort: number | null;
}

type LegacyChoice = string | { value: string; text?: string };

/**
 * A select's choices from configJson: config.choices (the legacy [{ value, text }] array) or, failing that,
 * legacyChoices text split on new lines/commas. Blank and duplicate values are dropped so the pack validates.
 */
export function legacyPackChoices(configJson: string | null | undefined): LegacyChoice[] {
  let config: Record<string, unknown> | null = null;
  try {
    const parsed = configJson ? JSON.parse(configJson) : null;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) config = parsed;
  } catch { /* no usable config */ }
  const raw: unknown[] = Array.isArray(config?.choices)
    ? config.choices
    : typeof config?.legacyChoices === "string" ? config.legacyChoices.split(/[\r\n,]+/).map((c) => c.trim()) : [];
  const seen = new Set<string>();
  const out: LegacyChoice[] = [];
  for (const c of raw) {
    let choice: LegacyChoice | null = null;
    if (typeof c === "string" || typeof c === "number") choice = String(c);
    else if (c && typeof c === "object") {
      const o = c as { value?: unknown; text?: unknown; label?: unknown };
      const text = typeof o.text === "string" ? o.text : typeof o.label === "string" ? o.label : undefined;
      const value = o.value !== undefined && o.value !== null && o.value !== "" ? String(o.value) : text;
      if (value !== undefined) choice = text !== undefined && text !== "" ? { value, text } : { value };
    }
    const value = typeof choice === "string" ? choice : choice?.value;
    if (!choice || !value || !value.trim() || seen.has(value)) continue;
    seen.add(value);
    out.push(choice);
  }
  return out;
}

/** Field definition for a migrated field: the six legacy types; anything else (or a select without choices) is text. */
export function legacyFieldDefinition(row: LegacyCustomFieldRow, index: number) {
  const choices = row.fieldType === "select" ? legacyPackChoices(row.configJson) : [];
  let type = row.fieldType && LEGACY_ENGINE_TYPES.has(row.fieldType) ? row.fieldType : "text";
  if (type === "select" && choices.length === 0) type = "text";
  return {
    key: row.keyName,
    label: (row.name || "").trim() || "Untitled Field",
    type,
    ...(type === "select" ? { choices } : {}),
    sort: typeof row.sort === "number" && Number.isFinite(row.sort) ? row.sort : index
  };
}

/** configJson matching what publishing the pack would store for this definition, so the first sync changes nothing. */
export function legacyDefinitionConfigJson(def: ReturnType<typeof legacyFieldDefinition>): string | null {
  return def.choices ? JSON.stringify({ choices: def.choices }) : null;
}

/** The engine-1 manifest that places a church's migrated person fields on the person page and edit form. */
export function buildLegacyPersonFieldsManifest(rows: LegacyCustomFieldRow[]) {
  const fields = rows.map((r, i) => legacyFieldDefinition(r, i));
  return {
    engine: 1,
    id: LEGACY_PACK_ID,
    name: LEGACY_PACK_NAME,
    description: "Migrated from legacy Person Custom Fields.",
    version: "1.0.0",
    objects: { person: { fields } },
    screens: {
      "person.overview": {
        slots: {
          "identity.details": fields.map((f) => ({ type: LEGACY_DISPLAY_FOR_TYPE[f.type] ?? "text", bind: `custom.${f.key}`, label: f.label }))
        }
      },
      "person.edit": {
        slots: {
          "custom.sections": fields.map((f) => ({ input: LEGACY_INPUT_FOR_TYPE[f.type] ?? "text", bind: `custom.${f.key}`, grid: { xs: 12, sm: 6 } }))
        }
      }
    }
  };
}

/**
 * One published legacy-person-fields pack per church whose fields came from personFields, unless it already has
 * one. Its fields switch to source "manifest" owned by the pack, with name/type/config/sort matching the pack.
 * Only rows still marked "legacy" are taken, so fields another pack already owns are left alone.
 */
async function createLegacyPersonFieldsPacks(db: Kysely<any>) {
  if (!(await tableExists(db, "personFields"))) return;
  const migrated = await sql<LegacyCustomFieldRow & { id: string; churchId: string }>`
    SELECT cf.id, cf.churchId, cf.keyName, cf.name, cf.fieldType, cf.configJson, cf.sort
    FROM customFields cf
    INNER JOIN personFields pf ON pf.id = cf.id AND pf.churchId = cf.churchId
    WHERE cf.entityType = 'person' AND cf.source = 'legacy' AND cf.archived = b'0'
      AND NOT EXISTS (SELECT 1 FROM churchCustomizations cc WHERE cc.churchId = cf.churchId AND cc.packId = ${LEGACY_PACK_ID})
    ORDER BY cf.churchId, cf.sort, cf.name, cf.id
  `.execute(db);
  if (migrated.rows.length === 0) return;

  const byChurch = new Map<string, (typeof migrated.rows)[number][]>();
  for (const r of migrated.rows) {
    if (!byChurch.has(r.churchId)) byChurch.set(r.churchId, []);
    byChurch.get(r.churchId).push(r);
  }

  for (const [churchId, rows] of byChurch) {
    const manifest = buildLegacyPersonFieldsManifest(rows);
    await db.transaction().execute(async (trx) => {
      await trx.insertInto("churchCustomizations").values({
        id: UniqueIdHelper.shortId(),
        churchId,
        packId: LEGACY_PACK_ID,
        name: LEGACY_PACK_NAME,
        status: "published",
        version: 1,
        manifestJson: JSON.stringify(manifest, null, 2),
        enabled: true,
        sort: 0,
        updatedBy: null,
        updatedAt: new Date()
      }).execute();
      for (let i = 0; i < rows.length; i++) {
        const def = manifest.objects.person.fields[i];
        await trx.updateTable("customFields").set({
          source: "manifest",
          packId: LEGACY_PACK_ID,
          name: def.label.slice(0, 100),
          fieldType: def.type,
          configJson: legacyDefinitionConfigJson(def),
          sort: def.sort
        }).where("churchId", "=", churchId).where("id", "=", rows[i].id).execute();
      }
    });
  }
}

export async function up(db: Kysely<any>): Promise<void> {
  await createTables(db);
  await ensureIndexes(db);
  await backfillPersonFields(db);
  await backfillPersonFieldValues(db);
  await createLegacyPersonFieldsPacks(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.dropTable("churchCustomizations").ifExists().execute();
  await db.schema.dropTable("customFieldValues").ifExists().execute();
  await db.schema.dropTable("customFields").ifExists().execute();
}
