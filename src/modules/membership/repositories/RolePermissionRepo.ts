import { injectable } from "inversify";
import { sql } from "kysely";
import { getDb } from "../db/index.js";
import { UniqueIdHelper } from "@churchapps/apihelper";
import { RolePermission, Api, LoginUserChurch } from "../models/index.js";
import { ArrayHelper } from "@churchapps/apihelper";
import { demoStore } from "../../../shared/infrastructure/demo/ChurchStore.js";
import { productionChurchStorageEnabled } from "../../../shared/infrastructure/demo/productionChurchStorage.js";
import { inPilot, reservedPilot } from "../../../shared/infrastructure/demo/productionPilot.js";
import { loadOwnedRoleChurches } from "./RoleMemberRepo.js";

interface PermissionRow {
  churchName: string;
  churchId: string;
  subDomain: string;
  apiName: RolePermission["apiName"];
  contentType: RolePermission["contentType"];
  contentId: string;
  action: RolePermission["action"];
  personId?: string;
  membershipStatus?: string;
  archivedDate: Date;
  address1: string;
  address2: string;
  city: string;
  state: string;
  zip: string;
  country: string;
}

@injectable()
export class RolePermissionRepo {
  public async save(model: RolePermission) {
    return model.id ? this.update(model) : this.create(model);
  }

  private async create(model: RolePermission): Promise<RolePermission> {
    model.id = UniqueIdHelper.shortId();
    await getDb().insertInto("rolePermissions").values({
      id: model.id,
      churchId: model.churchId,
      roleId: model.roleId,
      apiName: model.apiName,
      contentType: model.contentType,
      contentId: model.contentId,
      action: model.action
    }).execute();
    return model;
  }

  private async update(model: RolePermission): Promise<RolePermission> {
    await getDb().updateTable("rolePermissions").set({
      roleId: model.roleId,
      apiName: model.apiName,
      contentType: model.contentType,
      contentId: model.contentId,
      action: model.action
    }).where("id", "=", model.id).where("churchId", "=", model.churchId).execute();
    return model;
  }

  public async deleteForRole(churchId: string, roleId: string) {
    await getDb().deleteFrom("rolePermissions").where("churchId", "=", churchId).where("roleId", "=", roleId).execute();
  }

  public async delete(churchId: string, id: string) {
    await getDb().deleteFrom("rolePermissions").where("churchId", "=", churchId).where("id", "=", id).execute();
  }

  public async load(churchId: string, id: string) {
    return (await getDb().selectFrom("rolePermissions").selectAll().where("id", "=", id).where("churchId", "=", churchId).executeTakeFirst()) ?? null;
  }

  public async loadAll(churchId: string) {
    return getDb().selectFrom("rolePermissions").selectAll().where("churchId", "=", churchId).execute();
  }

  public async loadForUser(userId: string, removeUniversal: boolean, unavailable?: Set<string>): Promise<LoginUserChurch[]> {
    const store = demoStore();
    const roleEngine = productionChurchStorageEnabled() ? sql`` : sql`AND s.engine='sqlite2'`;
    const loadDirectory = () => (store?.sqliteDirectory ? sql<PermissionRow>`
      SELECT DISTINCT c.name AS churchName, r.churchId, c.subDomain, rp.apiName, rp.contentType, rp.contentId, rp.action,
        NULL AS personId, NULL AS membershipStatus, c.archivedDate, c.address1, c.address2, c.city, c.state, c.zip, c.country
      FROM roleMembers rm
      INNER JOIN roles r ON r.id=rm.roleId AND r.churchId=rm.churchId
      INNER JOIN rolePermissions rp ON rp.roleId=r.id AND rp.churchId=r.churchId
      LEFT JOIN churches c ON c.id=r.churchId
      WHERE rm.userId=${userId} AND r.churchId='0'
      ORDER BY rp.apiName, rp.contentType, rp.contentId, rp.action
    ` : sql<PermissionRow>`
      SELECT c.name AS churchName, r.churchId, c.subDomain, rp.apiName, rp.contentType, rp.contentId, rp.action, p.id AS personId, p.membershipStatus,
        c.archivedDate, c.address1, c.address2, c.city, c.state, c.zip, c.country
      FROM roleMembers rm INNER JOIN roles r ON r.id=rm.roleId
      INNER JOIN rolePermissions rp ON rp.roleId=r.id LEFT JOIN churches c ON c.id=r.churchId
      LEFT JOIN userChurches uc ON uc.churchId=r.churchId AND uc.userId=rm.userId
      LEFT JOIN people p ON p.id=uc.personId AND p.churchId=uc.churchId AND (p.removed=0 OR p.removed IS NULL)
      WHERE rm.userId=${userId} AND (COALESCE(rp.contentType,'') <> 'Server' OR r.churchId='0')
      ${store ? sql`AND NOT EXISTS (SELECT 1 FROM demoChurchStorage s WHERE s.churchId=r.churchId ${roleEngine})` : sql``}
      GROUP BY c.name, r.churchId, rp.apiName, rp.contentType, rp.contentId, rp.action, p.id, p.membershipStatus, c.archivedDate
      ORDER BY c.name, r.churchId, rp.apiName, rp.contentType, rp.contentId, rp.action, p.id, p.membershipStatus, c.archivedDate
    `).execute(getDb());
    const [{ rows: data }, ownedChurches] = store
      ? await Promise.all([store.run("", loadDirectory), loadOwnedRoleChurches(userId)])
      : [await loadDirectory(), []] as const;
    if (store) {
      const started = Date.now();
      for (let offset = 0; offset < ownedChurches.length; offset += 4) {
        if (Date.now() - started >= 8000) {
          const skipped = ownedChurches.slice(offset);
          for (const churchId of skipped) unavailable?.add(churchId);
          console.warn("Skipped demo church role lookups after time budget", { churchIds: skipped });
          break;
        }
        const rows = await Promise.all(ownedChurches.slice(offset, offset + 4).map(async (churchId) => {
          try {
            return await this.loadOwnedPermissions(churchId, userId);
          } catch {
            unavailable?.add(churchId);
            console.warn("Skipped unavailable demo church role lookup", { churchId });
            return [];
          }
        }));
        data.push(...rows.flat());
      }
      // Keep the server-wide record first so its grants also apply to local roles.
      data.sort((a, b) => Number(b.churchId === "0") - Number(a.churchId === "0") ||
        (a.churchName || "").localeCompare(b.churchName || "") || a.churchId.localeCompare(b.churchId));
    }

    const result: LoginUserChurch[] = [];
    let currentUserChurch: LoginUserChurch = null;
    let currentApi: Api = null;
    let reportingApi: Api = null;
    data.forEach((row) => {
      if (reservedPilot(row.churchId) && !inPilot()) return;
      if (currentUserChurch === null || row.churchId !== currentUserChurch.church.id) {
        currentUserChurch = {
          church: {
            id: row.churchId,
            name: row.churchName,
            subDomain: row.subDomain,
            archivedDate: row.archivedDate,
            address1: row.address1,
            address2: row.address2,
            city: row.city,
            state: row.state,
            zip: row.zip,
            country: row.country
          },
          person: {
            id: row.personId,
            membershipStatus: row.membershipStatus
          },
          apis: []
        };
        result.push(currentUserChurch);
        currentApi = null;
        reportingApi = { keyName: "ReportingApi", permissions: [] };
        currentUserChurch.apis.push(reportingApi);
      }
      if (currentApi === null || row.apiName !== currentApi.keyName) {
        currentApi = { keyName: row.apiName, permissions: [] };
        currentUserChurch.apis.push(currentApi);
      }

      const permission: RolePermission = { action: row.action, contentId: row.contentId, contentType: row.contentType };
      currentApi.permissions.push(permission);
    });

    if (result.length > 0 && this.applyUniversal(result) && removeUniversal) result.splice(0, 1);

    for (let i = result.length - 1; i >= 0; i--) {
      if (result[i].church.archivedDate) result.splice(i, 1);
    }

    return result;
  }

  public async loadForChurch(churchId: string, univeralChurch: LoginUserChurch): Promise<LoginUserChurch> {
    const loadDirectory = () => sql<PermissionRow>`SELECT c.name AS churchName, r.churchId, c.subDomain, rp.apiName, rp.contentType, rp.contentId, rp.action, c.archivedDate, c.address1, c.address2, c.city, c.state, c.zip, c.country FROM roles r INNER JOIN rolePermissions rp ON rp.roleId=r.id LEFT JOIN churches c ON c.id=r.churchId WHERE c.id=${churchId} AND (COALESCE(rp.contentType,'') <> 'Server' OR r.churchId='0') GROUP BY c.name, r.churchId, rp.apiName, rp.contentType, rp.contentId, rp.action ORDER BY c.name, r.churchId, rp.apiName, rp.contentType, rp.contentId, rp.action`.execute(getDb());
    const store = demoStore();
    const data = await store?.owns(churchId)
      ? await this.loadOwnedPermissions(churchId)
      : (await (store ? store.run("", loadDirectory) : loadDirectory())).rows;
    let result: LoginUserChurch = null;
    let currentApi: Api = null;
    data.forEach((row) => {
      if (result === null) {
        result = {
          church: {
            id: row.churchId,
            subDomain: row.subDomain,
            name: row.churchName,
            archivedDate: row.archivedDate,
            address1: row.address1,
            address2: row.address2,
            city: row.city,
            state: row.state,
            zip: row.zip,
            country: row.country
          },
          person: {
            id: row.personId || "",
            membershipStatus: ""
          },
          apis: []
        };
        currentApi = null;
      }

      if (currentApi === null || row.apiName !== currentApi.keyName) {
        currentApi = { keyName: row.apiName, permissions: [] };
        result.apis.push(currentApi);
        // Apply universal permissions
        if (univeralChurch !== null) {
          univeralChurch.apis.forEach((universalApi) => {
            if (universalApi.keyName === currentApi.keyName) {
              universalApi.permissions.forEach((perm: RolePermission) => {
                currentApi.permissions.push(perm);
              });
            }
          });
        }
      }

      const permission: RolePermission = { action: row.action, contentId: row.contentId, contentType: row.contentType };
      currentApi.permissions.push(permission);
    });
    return result;
  }

  public async loadUserPermissionInChurch(userId: string, churchId: string) {
    const loadDirectory = () => sql<PermissionRow>`SELECT c.name AS churchName, r.churchId, c.subDomain, rp.apiName, rp.contentType, rp.contentId, rp.action, c.archivedDate, c.address1, c.address2, c.city, c.state, c.zip, c.country FROM roleMembers rm INNER JOIN roles r ON r.id=rm.roleId INNER JOIN rolePermissions rp ON rp.roleId=r.id LEFT JOIN churches c ON c.id=r.churchId WHERE rm.userId=${userId} AND r.churchId=${churchId} AND c.archivedDate IS NULL AND (COALESCE(rp.contentType,'') <> 'Server' OR r.churchId='0') GROUP BY c.name, r.churchId, rp.apiName, rp.contentType, rp.contentId, rp.action ORDER BY c.name, r.churchId, rp.apiName, rp.contentType, rp.contentId, rp.action`.execute(getDb());
    const store = demoStore();
    const data = await store?.owns(churchId)
      ? await this.loadOwnedPermissions(churchId, userId)
      : (await (store ? store.run("", loadDirectory) : loadDirectory())).rows;

    let result: LoginUserChurch = null;
    let currentApi: Api = null;

    data.forEach((row) => {
      if (result === null) {
        result = {
          church: {
            id: row.churchId,
            subDomain: row.subDomain,
            name: row.churchName,
            archivedDate: row.archivedDate,
            address1: row.address1,
            address2: row.address2,
            city: row.city,
            state: row.state,
            zip: row.zip,
            country: row.country
          },
          person: {
            id: row.personId || "",
            membershipStatus: ""
          },
          apis: []
        };
        currentApi = null;
      }

      if (currentApi === null || row.apiName !== currentApi.keyName) {
        currentApi = { keyName: row.apiName, permissions: [] };
        result.apis.push(currentApi);
      }

      const permission: RolePermission = { action: row.action, contentId: row.contentId, contentType: row.contentType };
      currentApi.permissions.push(permission);
    });

    return result;
  }

  private async loadOwnedPermissions(churchId: string, userId?: string): Promise<PermissionRow[]> {
    const store = demoStore();
    const church = await getDb().selectFrom("churches")
      .select([
        "name as churchName", "subDomain", "archivedDate", "address1", "address2", "city", "state", "zip", "country"
      ])
      .where("id", "=", churchId).executeTakeFirst();
    if (!church || (userId !== undefined && church.archivedDate)) return [];
    return store.run(churchId, async () => {
      if (!store.current()?.owned) throw new Error("Demo church ownership assignment changed");
      let query = getDb().selectFrom("roles as r")
        .innerJoin("rolePermissions as rp", (join) => join.onRef("rp.roleId", "=", "r.id").onRef("rp.churchId", "=", "r.churchId"))
        .select(["rp.apiName", "rp.contentType", "rp.contentId", "rp.action"])
        .distinct()
        .where("r.churchId", "=", churchId)
        .where(sql<boolean>`COALESCE(rp.contentType,'') <> 'Server'`);
      if (userId !== undefined) {
        query = query.innerJoin("roleMembers as rm", (join) => join.onRef("rm.roleId", "=", "r.id").onRef("rm.churchId", "=", "r.churchId"))
          .where("rm.userId", "=", userId);
      }
      const rows = await query.orderBy("rp.apiName").orderBy("rp.contentType").orderBy("rp.contentId").orderBy("rp.action").execute();
      return rows.map((permission) => ({ ...church, churchId, ...permission }));
    });
  }

  // Apply site admin priviledges that aren't tied to a specific church.
  private applyUniversal(userChurches: LoginUserChurch[]) {
    if (userChurches[0].church.id !== "0") return false;
    for (let i = 1; i < userChurches.length; i++) {
      const currentUserChurch = userChurches[i];

      userChurches[0].apis.forEach((universalApi) => {
        const api = ArrayHelper.getOne(currentUserChurch.apis, "keyName", universalApi.keyName);
        if (api === null) currentUserChurch.apis.push({ ...universalApi });
        else {
          universalApi.permissions.forEach((perm: RolePermission) => {
            api.permissions.push(perm);
          });
        }
      });
    }
    return true;
  }

  public async loadByRoleId(churchId: string, roleId: string): Promise<RolePermission[]> {
    return getDb().selectFrom("rolePermissions").selectAll().where("churchId", "=", churchId).where("roleId", "=", roleId).execute() as Promise<RolePermission[]>;
  }

  // permissions applied to all the members of church
  public async loadForEveryone(churchId: string) {
    const store = demoStore();
    if (await store?.owns(churchId)) {
      const church = await getDb().selectFrom("churches").select(["name as churchName", "subDomain"])
        .where("id", "=", churchId).executeTakeFirst();
      const permissions = await store.run(churchId, () => {
        if (!store.current()?.owned) throw new Error("Demo church ownership assignment changed");
        return getDb().selectFrom("rolePermissions").selectAll()
          .where("churchId", "=", churchId).where("roleId", "is", null).execute();
      });
      return permissions.map((permission) => ({ ...permission, churchName: church?.churchName ?? null, subDomain: church?.subDomain ?? null }));
    }
    return getDb().selectFrom("rolePermissions as rp")
      .leftJoin("churches as c", "c.id", "rp.churchId")
      .select([
        "rp.id", "rp.churchId", "rp.roleId", "rp.apiName", "rp.contentType", "rp.contentId", "rp.action", "c.name as churchName", "c.subDomain"
      ])
      .where("rp.churchId", "=", churchId)
      .where("rp.roleId", "is", null)
      .execute();
  }

  // Everyone permissions for several churches at once, keyed by churchId and grouped into the apis shape a login carries.
  public async loadEveryoneApis(churchIds: string[]): Promise<Record<string, Api[]>> {
    const result: Record<string, Api[]> = {};
    if (churchIds.length === 0) return result;
    const loadPermissions = (ids: string[]) => getDb().selectFrom("rolePermissions")
      .select(["churchId", "apiName", "contentType", "contentId", "action"])
      .where("churchId", "in", ids)
      .where("roleId", "is", null)
      .where(sql<boolean>`COALESCE(contentType,'') <> 'Server'`)
      .orderBy("churchId").orderBy("apiName").orderBy("contentType").orderBy("action")
      .execute();
    const store = demoStore();
    let rows: Awaited<ReturnType<typeof loadPermissions>>;
    if (store) {
      const owned: string[] = [];
      const shared: string[] = [];
      for (const id of new Set(churchIds)) (await store.owns(id) ? owned : shared).push(id);
      const local = owned.map((id) => store.run(id, () => {
        if (!store.current()?.owned) throw new Error("Demo church ownership assignment changed");
        return loadPermissions([id]);
      }));
      if (shared.length) local.push(store.run("", () => loadPermissions(shared)));
      rows = (await Promise.all(local)).flat();
    } else {
      rows = await loadPermissions(churchIds);
    }
    rows.forEach((row) => {
      const apis = (result[row.churchId] ??= []);
      let api = apis.find((a) => a.keyName === row.apiName);
      if (!api) {
        api = { keyName: row.apiName, permissions: [] };
        apis.push(api);
      }
      api.permissions.push({ action: row.action, contentId: row.contentId, contentType: row.contentType });
    });
    return result;
  }

  public saveAll(models: RolePermission[]) {
    const promises: Promise<RolePermission>[] = [];
    models.forEach((model) => { promises.push(this.save(model)); });
    return Promise.all(promises);
  }

  public insert(model: RolePermission): Promise<RolePermission> {
    return this.create(model);
  }

  public convertToModel(_churchId: string, data: RolePermission) { return data; }
  public convertAllToModel(_churchId: string, data: RolePermission[]) { return data || []; }
}
