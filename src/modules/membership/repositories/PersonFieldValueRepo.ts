import { injectable } from "inversify";
import { getDb } from "../db/index.js";
import { isMissingTable } from "../db/transaction.js";
import { CustomFieldValue, PersonFieldValue } from "../models/index.js";
import { CustomFieldValueRepo } from "./CustomFieldValueRepo.js";
import { CustomFieldHelper } from "../helpers/CustomFieldHelper.js";

const ENTITY = "person";

// Person custom-field values in the legacy { id, churchId, personId, fieldId, value } shape, stored in the
// unified customFieldValues table (entityType = "person", entityId = personId).
@injectable()
export class PersonFieldValueRepo {
  private values = new CustomFieldValueRepo();

  public async save(model: PersonFieldValue): Promise<PersonFieldValue> {
    if (model.id) {
      const existing = await this.load(model.churchId, model.id);
      if (existing && existing.personId === model.personId && existing.fieldId === model.fieldId) {
        // Blank clears the value, as upsert() does, rather than storing "".
        if (CustomFieldHelper.isBlank(model.value)) {
          await this.delete(model.churchId, model.id);
          return { ...model, value: null };
        }
        await getDb().updateTable("customFieldValues").set({ value: model.value ?? null })
          .where("id", "=", model.id).where("churchId", "=", model.churchId).where("entityType", "=", ENTITY).execute();
        return model;
      }
    }
    return (await this.upsert(model.churchId, model.personId, model.fieldId, model.value)) ?? model;
  }

  public async delete(churchId: string, id: string) {
    await getDb().deleteFrom("customFieldValues").where("id", "=", id).where("churchId", "=", churchId).where("entityType", "=", ENTITY).execute();
  }

  // Person values only: a non-person field's values are never touched through the legacy routes.
  public async deleteForField(churchId: string, fieldId: string) {
    await this.values.deleteForField(churchId, ENTITY, fieldId);
  }

  public async load(churchId: string, id: string): Promise<PersonFieldValue | null> {
    const row = await getDb().selectFrom("customFieldValues").selectAll().where("id", "=", id).where("churchId", "=", churchId).where("entityType", "=", ENTITY).executeTakeFirst();
    return row ? this.rowToModel(row) : null;
  }

  public async loadForPerson(churchId: string, personId: string): Promise<PersonFieldValue[]> {
    try {
      return (await this.values.loadForEntity(churchId, ENTITY, personId)).map((r) => this.rowToModel(r));
    } catch (e) {
      if (!isMissingTable(e)) throw e;
      return getDb().selectFrom("personFieldValues").selectAll().where("churchId", "=", churchId).where("personId", "=", personId).execute();
    }
  }

  public async loadForField(churchId: string, fieldId: string): Promise<PersonFieldValue[]> {
    try {
      const rows = await this.values.loadForField(churchId, ENTITY, fieldId);
      return rows.map((r) => this.rowToModel(r));
    } catch (e) {
      if (!isMissingTable(e)) throw e;
      return getDb().selectFrom("personFieldValues").selectAll().where("churchId", "=", churchId).where("fieldId", "=", fieldId).execute();
    }
  }

  public async loadForPersonField(churchId: string, personId: string, fieldId: string): Promise<PersonFieldValue | null> {
    try {
      const row = await this.values.loadOne(churchId, ENTITY, personId, fieldId);
      return row ? this.rowToModel(row) : null;
    } catch (e) {
      if (!isMissingTable(e)) throw e;
      return (await getDb().selectFrom("personFieldValues").selectAll().where("churchId", "=", churchId).where("personId", "=", personId).where("fieldId", "=", fieldId).executeTakeFirst()) ?? null;
    }
  }

  // Upsert by (churchId, personId, fieldId); a blank value clears the row so the UI can unset a field.
  // A field id that isn't one of the church's person fields is ignored.
  public async upsert(churchId: string, personId: string, fieldId: string, value: string): Promise<PersonFieldValue | null> {
    if (!personId || !fieldId) return null;
    const field = await getDb().selectFrom("customFields").select("keyName").where("churchId", "=", churchId).where("id", "=", fieldId).where("entityType", "=", ENTITY).executeTakeFirst();
    if (!field) return null;
    const row = await this.values.upsert(churchId, ENTITY, personId, fieldId, field.keyName, value);
    return row ? this.rowToModel(row) : null;
  }

  protected rowToModel(row: CustomFieldValue): PersonFieldValue {
    return {
      id: row.id,
      churchId: row.churchId,
      personId: row.entityId,
      fieldId: row.fieldId,
      value: row.value
    };
  }

  // Loads already return the legacy shape; these stay for callers that still pass rows through them.
  public convertToModel(_churchId: string, data: PersonFieldValue) {
    return data ? { id: data.id, churchId: data.churchId, personId: data.personId, fieldId: data.fieldId, value: data.value } : data;
  }

  public convertAllToModel(_churchId: string, data: PersonFieldValue[]) {
    return (data || []).map((row) => this.convertToModel(_churchId, row));
  }
}
