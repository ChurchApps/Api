import { injectable } from "inversify";
import { UniqueIdHelper } from "@churchapps/apihelper";
import { LEGACY_PERSON_FIELD_TYPE_MAP, LEGACY_PERSON_FIELD_TYPE_REVERSE_MAP, type CustomFieldType } from "@churchapps/customizations";
import { getDb } from "../db/index.js";
import { isMissingTable, retryOnDuplicate } from "../db/transaction.js";
import { CustomField, PersonField } from "../models/index.js";
import { CustomFieldHelper } from "../helpers/CustomFieldHelper.js";

const ENTITY = "person";
type Row = Omit<CustomField, "config">;

// Person custom fields in the legacy { id, churchId, name, fieldType, choices, sort } shape, stored in the
// unified customFields table (entityType = "person"). fieldType is the legacy label ("Textbox", "Yes/No"…)
// and choices the legacy opaque JSON string ([{ value, text }]), so /personfields, list rules, workflows
// and GDPR export keep working unchanged.
@injectable()
export class PersonFieldRepo {
  public async save(model: PersonField): Promise<PersonField> {
    const existing = model.id ? await this.loadRow(model.churchId, model.id) : null;
    return existing ? this.update(existing, model) : this.create(model);
  }

  // Always a fresh id: a caller-chosen id could collide with (and so probe) another church's field. An auto-made
  // key a concurrent create took first is retried with the next free slug.
  private async create(model: PersonField): Promise<PersonField> {
    return retryOnDuplicate(async () => {
      const id = UniqueIdHelper.shortId();
      const used = new Set((await getDb().selectFrom("customFields").select("keyName").where("churchId", "=", model.churchId).where("entityType", "=", ENTITY).execute()).map((r) => r.keyName));
      await getDb().insertInto("customFields").values({
        id,
        churchId: model.churchId,
        entityType: ENTITY,
        keyName: CustomFieldHelper.uniqueKey(model.name, used),
        name: (model.name || "Untitled Field").slice(0, 100),
        fieldType: PersonFieldRepo.toEngineType(model.fieldType),
        configJson: PersonFieldRepo.mergeChoices(null, model.choices),
        source: "ui",
        packId: null,
        archived: false,
        sort: model.sort ?? 0
      }).execute();
      model.id = id;
      return model;
    });
  }

  private async update(existing: Row, model: PersonField): Promise<PersonField> {
    // "Textbox" maps back from text/textarea/email/…; keep the richer engine type when the legacy label still matches.
    const fieldType = model.fieldType === undefined || LEGACY_PERSON_FIELD_TYPE_REVERSE_MAP[existing.fieldType as CustomFieldType] === model.fieldType
      ? existing.fieldType
      : PersonFieldRepo.toEngineType(model.fieldType);
    await getDb().updateTable("customFields").set({
      name: model.name !== undefined ? (model.name || existing.name).slice(0, 100) : existing.name,
      fieldType,
      sort: model.sort ?? existing.sort,
      configJson: model.choices !== undefined ? PersonFieldRepo.mergeChoices(existing.configJson, model.choices) : existing.configJson
    }).where("id", "=", existing.id).where("churchId", "=", existing.churchId).execute();
    return model;
  }

  public async delete(churchId: string, id: string) {
    await getDb().deleteFrom("customFields").where("id", "=", id).where("churchId", "=", churchId).where("entityType", "=", ENTITY).execute();
  }

  private async loadRow(churchId: string, id: string): Promise<Row | null> {
    if (!id) return null;
    return (await getDb().selectFrom("customFields").selectAll().where("id", "=", id).where("churchId", "=", churchId).where("entityType", "=", ENTITY).executeTakeFirst()) ?? null;
  }

  /** By id, archived or not (list rules and workflow steps may still reference an archived field). */
  public async load(churchId: string, id: string): Promise<PersonField | null> {
    try {
      const row = await this.loadRow(churchId, id);
      return row ? this.rowToModel(row) : null;
    } catch (e) {
      if (!isMissingTable(e)) throw e;
      return (await getDb().selectFrom("personFields").selectAll().where("id", "=", id).where("churchId", "=", churchId).executeTakeFirst()) ?? null;
    }
  }

  public async loadAll(churchId: string): Promise<PersonField[]> {
    try {
      const rows = await getDb().selectFrom("customFields").selectAll()
        .where("churchId", "=", churchId).where("entityType", "=", ENTITY).where("archived", "=", false)
        .orderBy("sort").orderBy("name").execute();
      return rows.map((r) => this.rowToModel(r));
    } catch (e) {
      if (!isMissingTable(e)) throw e;
      return getDb().selectFrom("personFields").selectAll().where("churchId", "=", churchId).orderBy("sort").orderBy("name").execute();
    }
  }

  // One at a time: parallel creates would pick the same free slug and collide.
  public async saveAll(models: PersonField[]) {
    const result: PersonField[] = [];
    for (const model of models) result.push(await this.save(model));
    return result;
  }

  public static toEngineType(legacyType: string | undefined): string {
    if (!legacyType) return "text";
    return LEGACY_PERSON_FIELD_TYPE_MAP[legacyType] ?? legacyType;
  }

  public static toLegacyType(engineType: string | undefined): string {
    if (!engineType) return "Textbox";
    return LEGACY_PERSON_FIELD_TYPE_REVERSE_MAP[engineType as CustomFieldType] ?? engineType;
  }

  /** Legacy choices string → config.choices (other config keys kept). Unparseable text is kept verbatim. */
  public static mergeChoices(configJson: string | null | undefined, choices: string | null | undefined): string | null {
    const config = CustomFieldHelper.parseConfig(configJson) ?? {};
    delete config.choices;
    delete config.legacyChoices;
    if (choices !== null && choices !== undefined && choices !== "") {
      let parsed: unknown = null;
      try { parsed = JSON.parse(choices); } catch { /* kept verbatim below */ }
      if (Array.isArray(parsed)) config.choices = parsed;
      else config.legacyChoices = choices;
    }
    return Object.keys(config).length ? JSON.stringify(config) : null;
  }

  /** config.choices → the legacy [{ value, text }] JSON string. */
  public static legacyChoices(configJson: string | null | undefined): string | undefined {
    const config = CustomFieldHelper.parseConfig(configJson);
    if (!config) return undefined;
    if (typeof config.legacyChoices === "string") return config.legacyChoices;
    if (!Array.isArray(config.choices)) return undefined;
    return JSON.stringify(config.choices.map((c: unknown) => {
      if (typeof c === "string") return { value: c, text: c };
      if (c && typeof c === "object") {
        const o = c as { value?: string; text?: string; label?: string };
        return { ...o, text: o.text ?? o.label ?? o.value };
      }
      return c;
    }));
  }

  protected rowToModel(row: Row): PersonField {
    return {
      id: row.id,
      churchId: row.churchId,
      name: row.name,
      fieldType: PersonFieldRepo.toLegacyType(row.fieldType),
      sort: row.sort,
      choices: PersonFieldRepo.legacyChoices(row.configJson)
    };
  }

  // Loads already return the legacy shape; these stay for callers that still pass rows through them.
  public convertToModel(_churchId: string, data: PersonField) {
    return data ? { id: data.id, churchId: data.churchId, name: data.name, fieldType: data.fieldType, sort: data.sort, choices: data.choices ?? undefined } : data;
  }

  public convertAllToModel(_churchId: string, data: PersonField[]) {
    return (data || []).map((row) => this.convertToModel(_churchId, row));
  }
}
