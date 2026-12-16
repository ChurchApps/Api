import { directoryTables } from "../../../shared/infrastructure/demo/directoryTables.js";
import { injectable } from "inversify";
import { sql } from "kysely";
import { getDb } from "../db/index.js";
import { UniqueIdHelper } from "@churchapps/apihelper";
import { RoleMember } from "../models/index.js";
import { demoStore, withDemoChurch } from "../../../shared/infrastructure/demo/ChurchStore.js";
import { inPilot, reservedPilot } from "../../../shared/infrastructure/demo/productionPilot.js";

export async function loadOwnedRoleChurches(userId: string, includeArchived = false): Promise<string[]> {
  const store = demoStore();
  if (!store || !userId) return [];
  const { rows } = await sql<{ churchId: string }>`
    SELECT DISTINCT r.churchId FROM ${directoryTables.routes} r
    JOIN ${directoryTables.assignments} s ON s.churchId = r.churchId AND s.engine = 'sqlite2'
    JOIN churches c ON c.id = r.churchId
    WHERE r.kind = 'roleUser' AND r.entityId = ${userId}
    ${includeArchived ? sql`` : sql`AND c.archivedDate IS NULL`}
    ORDER BY r.churchId
  `.execute(store.directory());
  return rows.map(({ churchId }) => churchId).filter((churchId) => reservedPilot(churchId) === inPilot());
}

@injectable()
export class RoleMemberRepo {
  public async save(model: RoleMember) {
    return model.id ? this.update(model) : this.create(model);
  }

  private async create(model: RoleMember): Promise<RoleMember> {
    await this.reserveUserRoute(model);
    model.id = UniqueIdHelper.shortId();
    await getDb().insertInto("roleMembers").values({
      id: model.id,
      churchId: model.churchId,
      roleId: model.roleId,
      userId: model.userId,
      addedBy: model.addedBy,
      dateAdded: sql<Date>`NOW()`
    }).execute();
    return model;
  }

  private async update(model: RoleMember): Promise<RoleMember> {
    await this.reserveUserRoute(model);
    await getDb().updateTable("roleMembers").set({
      roleId: model.roleId,
      userId: model.userId,
      dateAdded: model.dateAdded,
      addedBy: model.addedBy
    }).where("id", "=", model.id).where("churchId", "=", model.churchId).execute();
    return model;
  }

  private async reserveUserRoute(model: RoleMember): Promise<void> {
    const store = demoStore();
    if (!model.userId || !await store?.owns(model.churchId)) return;
    const directory = store.directory();
    const { rows } = await sql<{ id: string }>`SELECT id FROM users WHERE id = ${model.userId}`.execute(directory);
    if (!rows.length) throw new Error("Role member must reference an existing user");
    model.userId = rows[0].id;
    const key = model.churchId + "/" + model.userId;
    // Reserve before writing the file, including when registration has an open SQLite transaction.
    // An extra reservation is harmless because every reader verifies the live membership.
    await sql`
      INSERT INTO ${directoryTables.routes} (kind, routeKey, churchId, entityId)
      VALUES ('roleUser', ${key}, ${model.churchId}, ${model.userId})
      ON DUPLICATE KEY UPDATE routeKey = routeKey
    `.execute(directory);
    const reservation = await sql<{ churchId: string; entityId: string }>`
      SELECT churchId, entityId FROM ${directoryTables.routes} WHERE kind = 'roleUser' AND routeKey = ${key}
    `.execute(directory);
    if (reservation.rows[0]?.churchId !== model.churchId || reservation.rows[0]?.entityId !== model.userId) {
      throw new Error("Role member route points to another user or church");
    }
  }

  public async load(churchId: string, id: string) {
    return (await getDb().selectFrom("roleMembers").selectAll().where("id", "=", id).where("churchId", "=", churchId).executeTakeFirst()) ?? null;
  }

  public async loadById(id: string, churchId: string): Promise<RoleMember> {
    return (await getDb().selectFrom("roleMembers").selectAll().where("id", "=", id).where("churchId", "=", churchId).executeTakeFirst()) ?? null;
  }

  public async loadByRoleId(roleId: string, churchId: string): Promise<RoleMember[]> {
    const store = demoStore();
    if (await store?.owns(churchId)) {
      return store.run(churchId, async () => {
        if (!store.current()?.owned) throw new Error("Demo church ownership assignment changed");
        const roles = await getDb().selectFrom("roleMembers").selectAll()
          .where("churchId", "=", churchId).where("roleId", "=", roleId).orderBy("dateAdded").execute();
        if (!roles.length) return [];
        const links = await getDb().selectFrom("userChurches").select(["userId", "personId"])
          .where("churchId", "=", churchId).where("userId", "in", [...new Set(roles.map((r) => r.userId))]).execute();
        const ids = [...new Set(links.map((link) => link.personId).filter(Boolean))];
        const people = ids.length ? await getDb().selectFrom("people").select("id")
          .where("churchId", "=", churchId).where("id", "in", ids).orderBy("lastName").orderBy("firstName").execute() : [];
        const order = new Map(people.map(({ id }, i) => [id.toLowerCase(), i + 1]));
        const members = roles.flatMap((role) => {
          const matches = links.filter((link) => link.userId === role.userId);
          return matches.length ? matches.map((link) => ({ ...role, personId: link.personId })) : [{ ...role, personId: null }];
        });
        return members.sort((a, b) => (order.get(a.personId?.toLowerCase()) ?? 0) - (order.get(b.personId?.toLowerCase()) ?? 0));
      });
    }
    return withDemoChurch(churchId, () => getDb().selectFrom("roleMembers as rm")
      .leftJoin("userChurches as uc", (join) => join.onRef("rm.userId", "=", "uc.userId").onRef("rm.churchId", "=", "uc.churchId"))
      .selectAll("rm")
      .leftJoin("people as p", (join) => join.onRef("p.id", "=", "uc.personId").onRef("p.churchId", "=", "rm.churchId"))
      .select("uc.personId")
      .where("rm.roleId", "=", roleId)
      .where("rm.churchId", "=", churchId)
      .orderBy("p.lastName")
      .orderBy("p.firstName")
      .orderBy("rm.dateAdded")
      .execute()) as Promise<RoleMember[]>;
  }

  public async delete(id: string, churchId: string): Promise<void> {
    await getDb().deleteFrom("roleMembers").where("id", "=", id).where("churchId", "=", churchId).execute();
  }

  public async deleteForRole(churchId: string, roleId: string) {
    await getDb().deleteFrom("roleMembers").where("churchId", "=", churchId).where("roleId", "=", roleId).execute();
  }

  public async deleteUser(userId: string) {
    const store = demoStore();
    const removeShared = () => getDb().deleteFrom("roleMembers").where("userId", "=", userId).execute();
    if (!store) return removeShared();
    for (const churchId of await loadOwnedRoleChurches(userId, true)) {
      await store.run(churchId, () => {
        if (!store.current()?.owned) throw new Error("Demo church ownership assignment changed");
        return this.deleteSelf(churchId, userId);
      });
    }
    return store.run("", removeShared);
  }

  public async deleteSelf(churchId: string, userId: string) {
    await withDemoChurch(churchId, () => getDb().deleteFrom("roleMembers").where("churchId", "=", churchId).where("userId", "=", userId).execute());
  }

  public async existsForUser(churchId: string, userId: string): Promise<boolean> {
    const row = await withDemoChurch(churchId, () => getDb().selectFrom("roleMembers").select("id")
      .where("churchId", "=", churchId).where("userId", "=", userId).executeTakeFirst());
    return !!row;
  }

  public async existsForUserAnywhere(userId: string): Promise<boolean> {
    const store = demoStore();
    const shared = () => getDb().selectFrom("roleMembers").select("churchId").where("userId", "=", userId).execute();
    const rows = await (store ? store.run("", shared) : shared());
    if (!store) return !!rows.length;
    const owned = new Set(await store.ownedChurches(true));
    if (rows.some((row) => !owned.has(row.churchId) && (!reservedPilot(row.churchId) || inPilot()))) return true;
    for (const churchId of await loadOwnedRoleChurches(userId, true)) {
      const exists = await store.run(churchId, () => {
        if (!store.current()?.owned) throw new Error("Demo church ownership assignment changed");
        return this.existsForUser(churchId, userId);
      });
      if (exists) return true;
    }
    return false;
  }

  /** Churches where this user is the only member of the Domain Admins role. */
  public async loadSoleDomainAdminChurchIds(userId: string, churchId?: string): Promise<string[]> {
    const store = demoStore();
    if (!store) return this.findSoleDomainAdminChurchIds(userId, churchId);
    if (churchId) return store.run(churchId, () => this.findSoleDomainAdminChurchIds(userId, churchId));
    const ownedChurches = await store.ownedChurches(true);
    const owned = new Set(ownedChurches);
    const shared = await store.run("", () => this.findSoleDomainAdminChurchIds(userId));
    const result = shared.filter((id) => !owned.has(id));
    for (const id of await loadOwnedRoleChurches(userId, true)) {
      result.push(...await store.run(id, () => {
        if (!store.current()?.owned) throw new Error("Demo church ownership assignment changed");
        return this.findSoleDomainAdminChurchIds(userId, id);
      }));
    }
    return result;
  }

  private async findSoleDomainAdminChurchIds(userId: string, churchId?: string): Promise<string[]> {
    let query = getDb().selectFrom("roleMembers as rm")
      .innerJoin("roles as r", (join) => join.onRef("r.id", "=", "rm.roleId").onRef("r.churchId", "=", "rm.churchId"))
      .select("rm.churchId")
      .where("r.name", "=", "Domain Admins")
      .where("rm.userId", "is not", null);
    if (churchId) query = query.where("rm.churchId", "=", churchId);
    const rows = await query
      .groupBy("rm.churchId")
      .having(sql`COUNT(DISTINCT rm.userId)`, "=", 1)
      .having(sql`MAX(rm.userId = ${userId})`, "=", 1)
      .execute();
    return rows.map((r) => r.churchId);
  }

  public async isSoleDomainAdmin(churchId: string, userId: string): Promise<boolean> {
    return (await this.loadSoleDomainAdminChurchIds(userId, churchId)).length > 0;
  }

  public async loadAll(churchId: string) {
    return getDb().selectFrom("roleMembers").selectAll().where("churchId", "=", churchId).execute();
  }

  public saveAll(models: RoleMember[]) {
    const promises: Promise<RoleMember>[] = [];
    models.forEach((model) => { promises.push(this.save(model)); });
    return Promise.all(promises);
  }

  public insert(model: RoleMember): Promise<RoleMember> {
    return this.create(model);
  }

  public convertToModel(_churchId: string, data: RoleMember) { return data; }
  public convertAllToModel(_churchId: string, data: RoleMember[]) { return data || []; }
}
