import { injectable } from "inversify";
import { UniqueIdHelper } from "@churchapps/apihelper";
import { ENTITY_TYPES, type CustomFieldDefinition, type CustomizationManifest, type EntityType } from "@churchapps/customizations";
import { sql } from "kysely";
import { getDb } from "../db/index.js";
import { retryOnDuplicate, withMembershipTransaction } from "../db/transaction.js";
import { CustomField } from "../models/index.js";
import { CustomFieldHelper } from "../helpers/CustomFieldHelper.js";

export interface FieldSyncResult {
  created: number;
  updated: number;
  archived: number;
}

export interface ActivePack {
  packId: string;
  manifest: CustomizationManifest;
}

type Row = Omit<CustomField, "config">;

interface ManifestDef {
  entityType: EntityType;
  def: CustomFieldDefinition;
  index: number;
  packId: string;
}

const defKey = (entityType: string, key: string) => `${entityType}:${key}`;

@injectable()
export class CustomFieldRepo {
  public async loadByChurch(churchId: string, entityType?: string, includeArchived = false): Promise<Row[]> {
    let q = getDb().selectFrom("customFields").selectAll().where("churchId", "=", churchId);
    if (entityType) q = q.where("entityType", "=", entityType);
    if (!includeArchived) q = q.where("archived", "=", false);
    return q.orderBy("entityType").orderBy("sort").orderBy("name").execute();
  }

  public async loadById(churchId: string, id: string): Promise<Row | null> {
    if (!id) return null;
    return (await getDb().selectFrom("customFields").selectAll().where("churchId", "=", churchId).where("id", "=", id).executeTakeFirst()) ?? null;
  }

  public async loadByIds(churchId: string, ids: string[]): Promise<Row[]> {
    const unique = [...new Set((ids || []).filter(Boolean))];
    if (unique.length === 0) return [];
    return getDb().selectFrom("customFields").selectAll().where("churchId", "=", churchId).where("id", "in", unique).execute();
  }

  public async loadByKey(churchId: string, entityType: string, keyName: string): Promise<Row | null> {
    if (!keyName) return null;
    return (await getDb().selectFrom("customFields").selectAll()
      .where("churchId", "=", churchId).where("entityType", "=", entityType).where("keyName", "=", keyName)
      .executeTakeFirst()) ?? null;
  }

  /**
   * Insert or update. Without an id, an existing (churchId, entityType, keyName) row is updated instead of
   * colliding with the unique key. A missing or invalid keyName becomes a unique slug of the name.
   */
  public async save(model: CustomField): Promise<Row> {
    const existing = model.id
      ? await this.loadById(model.churchId, model.id)
      : (CustomFieldHelper.isValidKey(model.keyName) ? await this.loadByKey(model.churchId, model.entityType, model.keyName) : null);
    if (existing) return this.update(existing, model);
    return this.create(model);
  }

  private async usedKeys(churchId: string, entityType: string): Promise<Set<string>> {
    const rows = await getDb().selectFrom("customFields").select("keyName").where("churchId", "=", churchId).where("entityType", "=", entityType).execute();
    return new Set(rows.map((r) => r.keyName));
  }

  /**
   * Always a fresh id (a caller-chosen id could collide with, and so probe, another church's field). An auto-made
   * key that a concurrent create took first is retried with the next free slug.
   */
  private async create(model: CustomField): Promise<Row> {
    const entityType = model.entityType || "person";
    return retryOnDuplicate(async () => {
      const used = await this.usedKeys(model.churchId, entityType);
      const keyName = CustomFieldHelper.isValidKey(model.keyName) && !used.has(model.keyName)
        ? model.keyName
        : CustomFieldHelper.uniqueKey(model.keyName || model.name, used);
      const row: Row = {
        id: UniqueIdHelper.shortId(),
        churchId: model.churchId,
        entityType,
        keyName,
        name: (model.name || keyName).slice(0, 100),
        fieldType: model.fieldType || "text",
        configJson: model.configJson ?? null,
        source: model.source || "ui",
        packId: model.packId ?? null,
        archived: !!model.archived,
        sort: model.sort ?? 0
      };
      await getDb().insertInto("customFields").values(row).execute();
      return row;
    });
  }

  private async update(existing: Row, model: CustomField): Promise<Row> {
    return retryOnDuplicate(() => withMembershipTransaction(async () => {
      let keyName = existing.keyName;
      if (model.keyName !== undefined && model.keyName !== existing.keyName) {
        const used = await this.usedKeys(existing.churchId, existing.entityType);
        used.delete(existing.keyName);
        keyName = CustomFieldHelper.isValidKey(model.keyName) && !used.has(model.keyName) ? model.keyName : CustomFieldHelper.uniqueKey(model.keyName, used);
      }
      const row: Row = {
        ...existing,
        keyName,
        name: model.name !== undefined ? (model.name || keyName).slice(0, 100) : existing.name,
        fieldType: model.fieldType ?? existing.fieldType,
        configJson: model.configJson !== undefined ? model.configJson : existing.configJson,
        source: model.source ?? existing.source,
        packId: model.packId !== undefined ? model.packId : existing.packId,
        archived: model.archived !== undefined ? !!model.archived : !!existing.archived,
        sort: model.sort ?? existing.sort
      };
      await getDb().updateTable("customFields").set({
        keyName: row.keyName,
        name: row.name,
        fieldType: row.fieldType,
        configJson: row.configJson,
        source: row.source,
        packId: row.packId,
        archived: row.archived,
        sort: row.sort
      }).where("churchId", "=", existing.churchId).where("id", "=", existing.id).execute();
      // Values carry the key for batch lookups; keep them in step with a renamed key (same transaction).
      if (keyName !== existing.keyName) {
        await getDb().updateTable("customFieldValues").set({ fieldKey: keyName })
          .where("churchId", "=", existing.churchId).where("entityType", "=", existing.entityType).where("fieldId", "=", existing.id)
          .execute();
      }
      return row;
    }));
  }

  public async archive(churchId: string, id: string) {
    await getDb().updateTable("customFields").set({ archived: true }).where("churchId", "=", churchId).where("id", "=", id).execute();
  }

  public async delete(churchId: string, id: string) {
    await getDb().deleteFrom("customFields").where("churchId", "=", churchId).where("id", "=", id).execute();
  }

  private static manifestDefs(packId: string, manifest: CustomizationManifest | null | undefined): ManifestDef[] {
    const out: ManifestDef[] = [];
    const objects = manifest?.objects && typeof manifest.objects === "object" ? manifest.objects : {};
    for (const entityType of ENTITY_TYPES) {
      const fields = objects[entityType]?.fields;
      if (!Array.isArray(fields)) continue;
      fields.forEach((def, index) => {
        if (def && CustomFieldHelper.isValidKey(def.key) && typeof def.type === "string") out.push({ entityType, def, index, packId });
      });
    }
    return out;
  }

  /**
   * Upserts each definition by (entityType, keyName) and archives manifest-owned fields that `isStale` selects
   * and no definition covers. Never touches values. Fields created by hand ("ui"/"legacy") keep their source
   * and are never archived here; a manifest that defines the same key just updates their label/type/config.
   */
  private async applyDefinitions(churchId: string, defs: Map<string, ManifestDef>, isStale: (row: Row) => boolean): Promise<FieldSyncResult> {
    const result: FieldSyncResult = { created: 0, updated: 0, archived: 0 };
    const existing = await this.loadByChurch(churchId, undefined, true);
    const byKey = new Map(existing.map((r) => [defKey(r.entityType, r.keyName), r]));

    for (const [k, d] of defs) {
      const row = byKey.get(k);
      const manifestOwned = !row || row.source === "manifest";
      const next = {
        name: (d.def.label || d.def.key).slice(0, 100),
        fieldType: d.def.type,
        configJson: CustomFieldHelper.configFromDefinition(d.def),
        sort: typeof d.def.sort === "number" ? d.def.sort : d.index,
        archived: false,
        source: manifestOwned ? "manifest" : row.source,
        packId: manifestOwned ? d.packId : row.packId
      };
      if (!row) {
        // A concurrent writer may have created the same key since it was read; update that row (keeping its
        // source and owner) instead of failing.
        await getDb().insertInto("customFields")
          .values({ id: UniqueIdHelper.shortId(), churchId, entityType: d.entityType, keyName: d.def.key, ...next })
          .onDuplicateKeyUpdate({
            name: sql`VALUES(${sql.ref("name")})`,
            fieldType: sql`VALUES(${sql.ref("fieldType")})`,
            configJson: sql`VALUES(${sql.ref("configJson")})`,
            sort: sql`VALUES(${sql.ref("sort")})`,
            archived: sql`VALUES(${sql.ref("archived")})`
          })
          .execute();
        result.created++;
        continue;
      }
      const changed = row.name !== next.name || row.fieldType !== next.fieldType || (row.configJson ?? null) !== next.configJson
        || row.sort !== next.sort || !!row.archived || row.source !== next.source || (row.packId ?? null) !== (next.packId ?? null);
      if (!changed) continue;
      await getDb().updateTable("customFields").set(next).where("churchId", "=", churchId).where("id", "=", row.id).execute();
      result.updated++;
    }

    const stale = existing.filter((r) => r.source === "manifest" && !r.archived && !defs.has(defKey(r.entityType, r.keyName)) && isStale(r));
    if (stale.length) {
      await getDb().updateTable("customFields").set({ archived: true }).where("churchId", "=", churchId).where("id", "in", stale.map((r) => r.id)).execute();
      result.archived = stale.length;
    }
    return result;
  }

  /** Non-destructive sync of one pack: upsert its fields, archive this pack's fields it no longer defines. */
  public async syncManifestFields(churchId: string, packId: string, manifest: CustomizationManifest): Promise<FieldSyncResult> {
    const defs = new Map<string, ManifestDef>();
    for (const d of CustomFieldRepo.manifestDefs(packId, manifest)) defs.set(defKey(d.entityType, d.def.key), d);
    return this.applyDefinitions(churchId, defs, (r) => r.packId === packId);
  }

  /**
   * Sync every active pack at once (in sort order; a later pack's definition of the same key wins, as in
   * mergeCustomizationManifests). Manifest fields no active pack defines are archived, values kept.
   */
  public async syncActivePacks(churchId: string, packs: ActivePack[]): Promise<FieldSyncResult> {
    const defs = new Map<string, ManifestDef>();
    for (const p of packs || []) {
      for (const d of CustomFieldRepo.manifestDefs(p.packId, p.manifest)) defs.set(defKey(d.entityType, d.def.key), d);
    }
    return this.applyDefinitions(churchId, defs, () => true);
  }

  /**
   * A pack was disabled or deleted: archive its manifest fields unless another enabled pack defines the same
   * (entityType, keyName), in which case that pack takes ownership.
   */
  public async archivePackFields(churchId: string, packId: string, otherActivePacks: ActivePack[] = []): Promise<FieldSyncResult> {
    const result: FieldSyncResult = { created: 0, updated: 0, archived: 0 };
    const others = new Map<string, string>();
    for (const p of otherActivePacks) {
      if (p.packId === packId) continue;
      for (const d of CustomFieldRepo.manifestDefs(p.packId, p.manifest)) others.set(defKey(d.entityType, d.def.key), p.packId);
    }
    const rows = await getDb().selectFrom("customFields").selectAll()
      .where("churchId", "=", churchId).where("source", "=", "manifest").where("packId", "=", packId).execute();
    const toArchive: string[] = [];
    const byOwner = new Map<string, string[]>();
    for (const r of rows) {
      const owner = others.get(defKey(r.entityType, r.keyName));
      if (owner) {
        if (!byOwner.has(owner)) byOwner.set(owner, []);
        byOwner.get(owner).push(r.id);
      } else if (!r.archived) {
        toArchive.push(r.id);
      }
    }
    for (const [owner, ids] of byOwner) {
      await getDb().updateTable("customFields").set({ packId: owner, archived: false }).where("churchId", "=", churchId).where("id", "in", ids).execute();
      result.updated += ids.length;
    }
    if (toArchive.length) {
      await getDb().updateTable("customFields").set({ archived: true }).where("churchId", "=", churchId).where("id", "in", toArchive).execute();
      result.archived = toArchive.length;
    }
    return result;
  }

  public convertToModel(row: Row | null | undefined): CustomField | null {
    if (!row) return null;
    return {
      id: row.id,
      churchId: row.churchId,
      entityType: row.entityType,
      keyName: row.keyName,
      name: row.name,
      fieldType: row.fieldType,
      configJson: row.configJson ?? null,
      config: CustomFieldHelper.parseConfig(row.configJson),
      source: row.source,
      packId: row.packId ?? null,
      archived: !!row.archived,
      sort: row.sort ?? 0
    };
  }

  public convertAllToModel(rows: Row[]): CustomField[] {
    return (rows || []).map((r) => this.convertToModel(r));
  }
}
