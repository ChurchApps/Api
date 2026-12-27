import { createDemoResource, withDemoOwner } from "../../../shared/infrastructure/demo/PublicRouting.js";
import { sql } from "kysely";
import { UniqueIdHelper } from "@churchapps/apihelper";
import { getDb } from "../db/index.js";
import { File } from "../models/index.js";

export class FileRepo {
  public async save(model: File) {
    return model.id ? this.update(model) : this.create(model);
  }

  private async create(model: File): Promise<File> {
    model.id = UniqueIdHelper.shortId();
    await createDemoResource("file", model.id, model.churchId, () => getDb().insertInto("files").values({
      id: model.id,
      churchId: model.churchId,
      contentType: model.contentType,
      contentId: model.contentId,
      fileName: model.fileName,
      contentPath: model.contentPath,
      fileType: model.fileType,
      size: model.size,
      provider: model.provider,
      externalId: model.externalId,
      dateModified: sql<Date>`NOW()`
    }).execute());
    return model;
  }

  private async update(model: File): Promise<File> {
    await getDb().updateTable("files").set({
      contentType: model.contentType,
      contentId: model.contentId,
      fileName: model.fileName,
      contentPath: model.contentPath,
      fileType: model.fileType,
      size: model.size,
      provider: model.provider,
      externalId: model.externalId,
      dateModified: model.dateModified
    }).where("id", "=", model.id).where("churchId", "=", model.churchId).execute();
    return model;
  }

  public async delete(churchId: string, id: string) {
    await getDb().deleteFrom("files").where("id", "=", id).where("churchId", "=", churchId).execute();
  }

  public async deleteForContent(churchId: string, contentType: string, contentId: string) {
    await getDb().deleteFrom("files")
      .where("churchId", "=", churchId)
      .where("contentType", "=", contentType)
      .where("contentId", "=", contentId)
      .execute();
  }

  public async load(churchId: string, id: string): Promise<File | undefined> {
    return (await getDb().selectFrom("files").selectAll().where("id", "=", id).where("churchId", "=", churchId).executeTakeFirst()) ?? null;
  }

  public async loadById(id: string): Promise<File | undefined> {
    return withDemoOwner("file", id, async () => (await getDb().selectFrom("files").selectAll().where("id", "=", id).executeTakeFirst()) ?? null);
  }

  public async countByProvider(churchId: string, provider: string): Promise<number> {
    const result = await getDb().selectFrom("files")
      .select(sql<number>`count(*)`.as("total"))
      .where("churchId", "=", churchId)
      .where("provider", "=", provider)
      .executeTakeFirst();
    return Number(result?.total || 0);
  }

  public async isExternalIdUsed(churchId: string, externalId: string, exceptId?: string): Promise<boolean> {
    let query = getDb().selectFrom("files").select("id").where("churchId", "=", churchId).where("externalId", "=", externalId);
    if (exceptId) query = query.where("id", "!=", exceptId);
    return !!(await query.executeTakeFirst());
  }

  public async loadAll(churchId: string): Promise<File[]> {
    return getDb().selectFrom("files").selectAll().where("churchId", "=", churchId).execute();
  }

  public async loadByIds(churchId: string, ids: string[]): Promise<File[]> {
    if (!ids || ids.length === 0) return [];
    return getDb().selectFrom("files").selectAll()
      .where("churchId", "=", churchId)
      .where("id", "in", ids).execute();
  }

  public async loadForContent(churchId: string, contentType: string, contentId: string): Promise<File[]> {
    return getDb().selectFrom("files").selectAll()
      .where("churchId", "=", churchId)
      .where("contentType", "=", contentType)
      .where("contentId", "=", contentId).execute();
  }

  public async loadForWebsite(churchId: string): Promise<File[]> {
    return getDb().selectFrom("files").selectAll()
      .where("churchId", "=", churchId)
      .where("contentType", "=", "website").execute();
  }

  public async loadTotalBytes(churchId: string, contentType: string, contentId: string): Promise<{ size: number }> {
    const result = await getDb().selectFrom("files")
      .select(sql<number>`IFNULL(sum(size), 0)`.as("size"))
      .where("churchId", "=", churchId)
      .where("contentType", "=", contentType)
      .where("contentId", "=", contentId)
      .executeTakeFirst();
    return result;
  }

  public convertToModel(_churchId: string, data: File) { return data; }
  public convertAllToModel(_churchId: string, data: File[]) { return data || []; }
}
