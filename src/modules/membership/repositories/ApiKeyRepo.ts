import { injectable } from "inversify";
import { sql } from "kysely";
import { getDb } from "../db/index.js";
import { UniqueIdHelper } from "@churchapps/apihelper";
import { ApiKey } from "../models/index.js";
import { demoStore } from "../../../shared/infrastructure/demo/ChurchStore.js";
import { findOwnedRoute, inDirectory, ownedRouteKey, releaseOwnedRoute, withActiveOwnedChurch, writeOwnedNamespace } from "../../../shared/infrastructure/demo/ownedRoutes.js";

@injectable()
export class ApiKeyRepo {
  public async save(model: ApiKey) {
    return model.id ? this.update(model) : this.create(model);
  }

  private async create(model: ApiKey): Promise<ApiKey> {
    model.id = UniqueIdHelper.shortId();
    const route = { churchId: model.churchId, entityId: model.id };
    await writeOwnedNamespace("apiKey", model.prefix, route, () => getDb().selectFrom("apiKeys").select(["churchId", "id as entityId"]).where("prefix", "=", model.prefix).executeTakeFirst(), () => getDb().insertInto("apiKeys").values({
      id: model.id,
      churchId: model.churchId,
      personId: model.personId,
      userId: model.userId,
      name: model.name,
      hashedKey: model.hashedKey,
      prefix: model.prefix,
      scopes: model.scopes,
      expiresAt: model.expiresAt,
      createdAt: sql<Date>`NOW()`
    }).execute());
    return model;
  }

  private async update(model: ApiKey): Promise<ApiKey> {
    await getDb().updateTable("apiKeys").set({
      name: model.name,
      scopes: model.scopes,
      expiresAt: model.expiresAt
    }).where("id", "=", model.id).where("churchId", "=", model.churchId).execute();
    return model;
  }

  // Lookup by the plaintext prefix — the indexed, unique credential segment.
  // Not church-scoped: the request hasn't been authenticated yet.
  public async loadByPrefix(prefix: string): Promise<ApiKey> {
    const route = await findOwnedRoute("apiKey", prefix);
    const store = demoStore();
    if (route && await store.owns(route.churchId)) {
      const key = await withActiveOwnedChurch(route.churchId, () => this.load(route.churchId, route.entityId));
      if (!key || ownedRouteKey(key.prefix) !== ownedRouteKey(prefix)) return null;
      return key;
    }
    if (store?.sqliteDirectory) return null;
    const row = await inDirectory(() => getDb().selectFrom("apiKeys").selectAll().where("prefix", "=", prefix).executeTakeFirst());
    if (row && await store?.owns(row.churchId)) return null;
    return this.rowToModel(row);
  }

  public async loadAll(churchId: string): Promise<ApiKey[]> {
    const rows = await getDb().selectFrom("apiKeys").selectAll().where("churchId", "=", churchId).orderBy("createdAt", "desc").execute();
    return rows.map((r) => this.rowToModel(r));
  }

  public async load(churchId: string, id: string): Promise<ApiKey> {
    const row = await getDb().selectFrom("apiKeys").selectAll().where("id", "=", id).where("churchId", "=", churchId).executeTakeFirst();
    return this.rowToModel(row);
  }

  public async delete(churchId: string, id: string) {
    const owned = await demoStore()?.owns(churchId);
    const existing = owned ? await this.load(churchId, id) : null;
    await getDb().deleteFrom("apiKeys").where("id", "=", id).where("churchId", "=", churchId).execute();
    if (existing) await releaseOwnedRoute("apiKey", existing.prefix, { churchId, entityId: id });
  }

  // Throttled to at most one write per key per 5 minutes — avoids a write on
  // every authenticated request. Called fire-and-forget; never blocks a request.
  public async touchLastUsed(id: string, churchId?: string) {
    let query = getDb().updateTable("apiKeys")
      .set({ lastUsedAt: sql<Date>`NOW()` })
      .where("id", "=", id)
      .where((eb) => eb.or([
        eb("lastUsedAt", "is", null),
        eb("lastUsedAt", "<", sql<Date>`DATE_SUB(NOW(), INTERVAL 5 MINUTE)`)
      ]));
    if (churchId) query = query.where("churchId", "=", churchId);
    await query.execute();
  }

  private rowToModel(row: ApiKey): ApiKey {
    if (!row) return null;
    return {
      id: row.id,
      churchId: row.churchId,
      personId: row.personId,
      userId: row.userId,
      name: row.name,
      hashedKey: row.hashedKey,
      prefix: row.prefix,
      scopes: row.scopes,
      lastUsedAt: row.lastUsedAt,
      expiresAt: row.expiresAt,
      createdAt: row.createdAt
    };
  }

  public convertToModel(_churchId: string, data: ApiKey) { return this.rowToModel(data); }
  public convertAllToModel(_churchId: string, data: ApiKey[]) { return (data || []).map((d) => this.rowToModel(d)); }
}
