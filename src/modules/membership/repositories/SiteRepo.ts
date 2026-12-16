import { injectable } from "inversify";
import { getDb } from "../db/index.js";
import { UniqueIdHelper } from "@churchapps/apihelper";
import { Site } from "../models/index.js";
import { demoStore } from "../../../shared/infrastructure/demo/ChurchStore.js";
import { findOwnedRoute, inDirectory, ownedRouteKey, releaseOwnedRoute, withActiveOwnedChurch, writeOwnedNamespace } from "../../../shared/infrastructure/demo/ownedRoutes.js";

@injectable()
export class SiteRepo {
  public async save(model: Site) {
    return model.id ? this.update(model) : this.create(model);
  }

  private async create(model: Site): Promise<Site> {
    model.id = UniqueIdHelper.shortId();
    await this.writeNamespace(model, () => getDb().insertInto("sites").values({
      id: model.id,
      churchId: model.churchId,
      name: model.name,
      subDomain: model.subDomain
    }).execute());
    return model;
  }

  private async update(model: Site): Promise<Site> {
    const owned = await demoStore()?.owns(model.churchId);
    const previous = owned ? await this.load(model.churchId, model.id) : null;
    if (owned && !previous) return model;
    const subDomain = model.subDomain === undefined ? previous?.subDomain : model.subDomain;
    await this.writeNamespace({ ...model, subDomain }, () => getDb().updateTable("sites").set({
      name: model.name,
      subDomain: model.subDomain
    }).where("id", "=", model.id).where("churchId", "=", model.churchId).execute());
    if (previous && ownedRouteKey(previous.subDomain) !== ownedRouteKey(subDomain)) {
      await releaseOwnedRoute("site", previous.subDomain, { churchId: model.churchId, entityId: model.id });
    }
    return model;
  }

  public async delete(churchId: string, id: string) {
    const existing = await demoStore()?.owns(churchId) ? await this.load(churchId, id) : null;
    await getDb().deleteFrom("sites").where("id", "=", id).where("churchId", "=", churchId).execute();
    if (existing) await releaseOwnedRoute("site", existing.subDomain, { churchId, entityId: id });
  }

  public async load(churchId: string, id: string) {
    return (await getDb().selectFrom("sites").selectAll().where("id", "=", id).where("churchId", "=", churchId).executeTakeFirst()) ?? null;
  }

  public async loadAll(churchId: string) {
    return getDb().selectFrom("sites").selectAll().where("churchId", "=", churchId).orderBy("name").execute();
  }

  // Subdomains are a global namespace — no churchId filter.
  public async loadBySubDomain(subDomain: string) {
    const store = demoStore();
    const route = await findOwnedRoute("site", subDomain);
    if (route && await store.owns(route.churchId)) {
      const row = await withActiveOwnedChurch(route.churchId, () => this.load(route.churchId, route.entityId));
      return row && ownedRouteKey(row.subDomain) === ownedRouteKey(subDomain) ? row : null;
    }
    if (store?.sqliteDirectory) return null;
    const row = await inDirectory(() => getDb().selectFrom("sites").selectAll().where("subDomain", "=", subDomain).executeTakeFirst());
    return row && !(await store?.owns(row.churchId)) ? row : null;
  }

  private writeNamespace<T>(model: Site, write: () => Promise<T>) {
    return writeOwnedNamespace("site", model.subDomain, { churchId: model.churchId, entityId: model.id }, () => getDb().selectFrom("sites").select(["churchId", "id as entityId"])
      .where("subDomain", "=", model.subDomain).executeTakeFirst(), write);
  }
  protected rowToModel(row: Site): Site {
    return {
      id: row.id,
      churchId: row.churchId,
      name: row.name,
      subDomain: row.subDomain
    };
  }

  public convertToModel(_churchId: string, data: Site) {
    if (!data) return null;
    return this.rowToModel(data);
  }

  public convertAllToModel(_churchId: string, data: Site[]) {
    if (!Array.isArray(data)) return [];
    return data.map((d) => this.rowToModel(d));
  }
}
