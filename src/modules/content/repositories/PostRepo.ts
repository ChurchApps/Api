import { demoStore } from "../../../shared/infrastructure/demo/ChurchStore.js";
import { sql } from "kysely";
import { injectable } from "inversify";
import { UniqueIdHelper } from "@churchapps/apihelper";
import { getDb } from "../db/index.js";
import { Post } from "../models/index.js";

@injectable()
export class PostRepo {
  public async save(model: Post) {
    if (model.publishDate && !(model.publishDate instanceof Date)) model.publishDate = new Date(model.publishDate);
    // A stray space typed in the category box must not split one category into two.
    if (typeof model.category === "string") model.category = model.category.trim();
    return model.id ? this.update(model) : this.create(model);
  }

  private async create(model: Post): Promise<Post> {
    if (!model.id) model.id = UniqueIdHelper.shortId();
    await getDb().insertInto("posts").values({
      id: model.id,
      churchId: model.churchId,
      title: model.title,
      slug: model.slug,
      excerpt: model.excerpt,
      content: model.content,
      authorId: model.authorId,
      photoUrl: model.photoUrl,
      publishDate: model.publishDate,
      category: model.category,
      tags: model.tags
    }).execute();
    return model;
  }

  private async update(model: Post): Promise<Post> {
    await getDb().updateTable("posts").set({
      title: model.title,
      slug: model.slug,
      excerpt: model.excerpt,
      content: model.content,
      authorId: model.authorId,
      photoUrl: model.photoUrl,
      publishDate: model.publishDate,
      category: model.category,
      tags: model.tags
    }).where("id", "=", model.id).where("churchId", "=", model.churchId).execute();
    return model;
  }

  public async delete(churchId: string, id: string) {
    await getDb().deleteFrom("posts").where("id", "=", id).where("churchId", "=", churchId).execute();
  }

  public async load(churchId: string, id: string): Promise<Post | undefined> {
    return (await getDb().selectFrom("posts").selectAll().where("id", "=", id).where("churchId", "=", churchId).executeTakeFirst()) ?? null;
  }

  public async loadAll(churchId: string): Promise<Post[]> {
    return getDb().selectFrom("posts").selectAll().where("churchId", "=", churchId).orderBy("publishDate", "desc").execute();
  }

  public async loadBySlug(churchId: string, slug: string): Promise<Post | undefined> {
    return (await getDb().selectFrom("posts").selectAll().where("churchId", "=", churchId).where("slug", "=", slug).executeTakeFirst()) ?? null;
  }

  public async loadPublishedBySlug(churchId: string, slug: string): Promise<Post | undefined> {
    return (await getDb().selectFrom("posts").selectAll()
      .where("churchId", "=", churchId)
      .where("slug", "=", slug)
      .where("publishDate", "is not", null)
      .where("publishDate", "<=", new Date())
      .executeTakeFirst()) ?? null;
  }

  // Tags are stored comma-separated ("art, music"), so match a whole tag: "art" must not match "heart".
  public static tagPattern(tag: string): string {
    const escaped = tag.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return "(^|,)[[:space:]]*" + escaped + "[[:space:]]*(,|$)";
  }

  public async loadPublished(churchId: string, options: { categories?: string[]; tag?: string; limit?: number; offset?: number; excludeIds?: string[] } = {}): Promise<Post[]> {
    let query = getDb().selectFrom("posts").selectAll()
      .where("churchId", "=", churchId)
      .where("publishDate", "is not", null)
      .where("publishDate", "<=", new Date());
    if (options.excludeIds?.length) query = query.where("id", "not in", options.excludeIds);
    // TRIM also matches posts saved with a stray space before categories were trimmed on save.
    const categories = [...new Set((options.categories || []).map((c) => (c || "").trim()).filter(Boolean))];
    if (categories.length === 1) query = query.where(sql<string>`TRIM(category)`, "=", categories[0]);
    else if (categories.length > 1) query = query.where(sql<string>`TRIM(category)`, "in", categories);
    if (options.tag) {
      query = await demoStore()?.assigned(churchId)
        ? query.where(sql<boolean>`has_tag(tags, ${options.tag})`)
        : query.where(sql<boolean>`tags REGEXP ${PostRepo.tagPattern(options.tag)}`);
    }
    query = query.orderBy("publishDate", "desc");
    if (options.limit) query = query.limit(options.limit);
    if (options.offset) query = query.offset(options.offset);
    return query.execute();
  }

  public async loadPublishedCategories(churchId: string, excludeIds?: string[]): Promise<string[]> {
    let query = getDb().selectFrom("posts").select("category").distinct()
      .where("churchId", "=", churchId)
      .where("publishDate", "is not", null)
      .where("publishDate", "<=", new Date())
      .where("category", "is not", null)
      .where("category", "!=", "");
    if (excludeIds?.length) query = query.where("id", "not in", excludeIds);
    const rows = await query.orderBy("category").execute();
    const names = new Set(rows.map((r) => (r.category || "").trim()).filter(Boolean));
    return [...names].sort((a, b) => a.localeCompare(b));
  }

  public convertToModel(_churchId: string, data: Post) { return data; }
  public convertAllToModel(_churchId: string, data: Post[]) { return data || []; }
}
