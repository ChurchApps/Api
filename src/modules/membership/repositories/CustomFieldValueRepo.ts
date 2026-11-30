import { injectable } from "inversify";
import { sql } from "kysely";
import { UniqueIdHelper } from "@churchapps/apihelper";
import { getDb } from "../db/index.js";
import { CustomFieldValue } from "../models/index.js";
import { CustomFieldHelper } from "../helpers/CustomFieldHelper.js";

const BATCH = 1000;
const WRITE_BATCH = 500;

export interface ValueWrite {
  entityType: string;
  entityId: string;
  fieldId: string;
  fieldKey: string;
  value: unknown;
}

@injectable()
export class CustomFieldValueRepo {
  public async loadForEntity(churchId: string, entityType: string, entityId: string): Promise<CustomFieldValue[]> {
    if (!entityId) return [];
    return getDb().selectFrom("customFieldValues").selectAll()
      .where("churchId", "=", churchId).where("entityType", "=", entityType).where("entityId", "=", entityId)
      .execute();
  }

  /** Batch load for table columns. Empty entityIds → []; fieldKeys narrows to those keys when given. */
  public async loadForEntities(churchId: string, entityType: string, entityIds: string[], fieldKeys?: string[]): Promise<CustomFieldValue[]> {
    const ids = [...new Set((entityIds || []).filter((id) => typeof id === "string" && id))];
    if (ids.length === 0) return [];
    const keys = Array.isArray(fieldKeys) ? [...new Set(fieldKeys.filter((k) => typeof k === "string" && k))] : null;
    if (keys && keys.length === 0) return [];
    const result: CustomFieldValue[] = [];
    for (let i = 0; i < ids.length; i += BATCH) {
      let q = getDb().selectFrom("customFieldValues").selectAll()
        .where("churchId", "=", churchId).where("entityType", "=", entityType).where("entityId", "in", ids.slice(i, i + BATCH));
      if (keys) q = q.where("fieldKey", "in", keys);
      result.push(...(await q.execute()));
    }
    return result;
  }

  public async loadForField(churchId: string, entityType: string, fieldId: string): Promise<CustomFieldValue[]> {
    return getDb().selectFrom("customFieldValues").selectAll()
      .where("churchId", "=", churchId).where("entityType", "=", entityType).where("fieldId", "=", fieldId)
      .execute();
  }

  public async loadOne(churchId: string, entityType: string, entityId: string, fieldId: string): Promise<CustomFieldValue | null> {
    return (await getDb().selectFrom("customFieldValues").selectAll()
      .where("churchId", "=", churchId).where("entityType", "=", entityType).where("entityId", "=", entityId).where("fieldId", "=", fieldId)
      .executeTakeFirst()) ?? null;
  }

  /**
   * Upsert by (churchId, entityType, entityId, fieldId). A null/undefined/"" value deletes the row and returns null.
   * The returned row has no id: on an update MySQL keeps the existing row's id, and reading it back would cost a query.
   */
  public async upsert(churchId: string, entityType: string, entityId: string, fieldId: string, fieldKey: string, value: unknown): Promise<CustomFieldValue | null> {
    await this.upsertMany(churchId, [{ entityType, entityId, fieldId, fieldKey, value }]);
    if (CustomFieldHelper.isBlank(value)) return null;
    return { churchId, entityType, entityId, fieldId, fieldKey, value: CustomFieldHelper.valueToText(value) };
  }

  /**
   * Batched upsert: multi-row INSERT … ON DUPLICATE KEY UPDATE (500 rows a statement) for values, and one DELETE per
   * entity for blank values. When the same (entityType, entityId, fieldId) appears twice, the last one wins.
   */
  public async upsertMany(churchId: string, items: ValueWrite[]): Promise<void> {
    const latest = new Map<string, ValueWrite>();
    for (const item of items || []) {
      if (!item?.entityType || !item.entityId || !item.fieldId) continue;
      latest.set(`${item.entityType}\u0000${item.entityId}\u0000${item.fieldId}`, item);
    }
    const rows: CustomFieldValue[] = [];
    const blanks = new Map<string, { entityType: string; entityId: string; fieldIds: string[] }>();
    for (const item of latest.values()) {
      if (CustomFieldHelper.isBlank(item.value)) {
        const k = `${item.entityType}\u0000${item.entityId}`;
        if (!blanks.has(k)) blanks.set(k, { entityType: item.entityType, entityId: item.entityId, fieldIds: [] });
        blanks.get(k).fieldIds.push(item.fieldId);
      } else {
        rows.push({ id: UniqueIdHelper.shortId(), churchId, entityType: item.entityType, entityId: item.entityId, fieldId: item.fieldId, fieldKey: item.fieldKey, value: CustomFieldHelper.valueToText(item.value) });
      }
    }
    for (const b of blanks.values()) {
      await getDb().deleteFrom("customFieldValues")
        .where("churchId", "=", churchId).where("entityType", "=", b.entityType).where("entityId", "=", b.entityId).where("fieldId", "in", b.fieldIds)
        .execute();
    }
    for (let i = 0; i < rows.length; i += WRITE_BATCH) {
      await getDb().insertInto("customFieldValues")
        .values(rows.slice(i, i + WRITE_BATCH))
        .onDuplicateKeyUpdate({ fieldKey: sql`VALUES(${sql.ref("fieldKey")})`, value: sql`VALUES(${sql.ref("value")})` })
        .execute();
    }
  }

  public async deleteForField(churchId: string, entityType: string, fieldId: string) {
    await getDb().deleteFrom("customFieldValues").where("churchId", "=", churchId).where("entityType", "=", entityType).where("fieldId", "=", fieldId).execute();
  }

  public async deleteForEntity(churchId: string, entityType: string, entityId: string) {
    await getDb().deleteFrom("customFieldValues").where("churchId", "=", churchId).where("entityType", "=", entityType).where("entityId", "=", entityId).execute();
  }

  public convertToModel(row: CustomFieldValue | null | undefined): CustomFieldValue | null {
    if (!row) return null;
    return { id: row.id, churchId: row.churchId, entityType: row.entityType, entityId: row.entityId, fieldId: row.fieldId, fieldKey: row.fieldKey, value: row.value ?? null };
  }

  public convertAllToModel(rows: CustomFieldValue[]): CustomFieldValue[] {
    return (rows || []).map((r) => this.convertToModel(r));
  }
}
