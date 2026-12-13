import { injectable } from "inversify";
import { sql } from "kysely";
import { getDb } from "../db/index.js";
import { UniqueIdHelper } from "@churchapps/apihelper";
import { MemberPermission } from "../models/index.js";
import { demoStore, withDemoChurch } from "../../../shared/infrastructure/demo/ChurchStore.js";

@injectable()
export class MemberPermissionRepo {
  public async save(model: MemberPermission) {
    return model.id ? this.update(model) : this.create(model);
  }

  private async create(model: MemberPermission): Promise<MemberPermission> {
    model.id = UniqueIdHelper.shortId();
    await getDb().insertInto("memberPermissions").values({
      id: model.id,
      churchId: model.churchId,
      memberId: model.memberId,
      contentType: model.contentType,
      contentId: model.contentId,
      action: model.action,
      emailNotification: model.emailNotification
    }).execute();
    return model;
  }

  private async update(model: MemberPermission): Promise<MemberPermission> {
    await getDb().updateTable("memberPermissions").set({
      memberId: model.memberId,
      contentType: model.contentType,
      contentId: model.contentId,
      action: model.action,
      emailNotification: model.emailNotification
    }).where("id", "=", model.id).where("churchId", "=", model.churchId).execute();
    return model;
  }

  public async delete(churchId: string, id: string) {
    await getDb().deleteFrom("memberPermissions").where("id", "=", id).where("churchId", "=", churchId).execute();
  }

  public async deleteByMemberId(churchId: string, memberId: string, contentId: string) {
    await getDb().deleteFrom("memberPermissions")
      .where("memberId", "=", memberId)
      .where("contentId", "=", contentId)
      .where("churchId", "=", churchId)
      .execute();
  }

  public async load(churchId: string, id: string) {
    return (await getDb().selectFrom("memberPermissions").selectAll().where("id", "=", id).where("churchId", "=", churchId).executeTakeFirst()) ?? null;
  }

  public async loadAll(churchId: string) {
    return getDb().selectFrom("memberPermissions").selectAll().where("churchId", "=", churchId).execute();
  }

  public async loadMyByForm(churchId: string, formId: string, personId: string) {
    return (await getDb().selectFrom("memberPermissions").selectAll()
      .where("churchId", "=", churchId)
      .where("contentType", "=", "form")
      .where("contentId", "=", formId)
      .where("memberId", "=", personId)
      .executeTakeFirst()) ?? null;
  }

  public async loadByEmailNotification(churchId: string, contentType: string, contentId: string, emailNotification: boolean) {
    return getDb().selectFrom("memberPermissions").selectAll()
      .where("churchId", "=", churchId)
      .where("contentType", "=", contentType)
      .where("contentId", "=", contentId)
      .where("emailNotification", "=", emailNotification)
      .execute();
  }

  public async loadFormsByPerson(churchId: string, personId: string) {
    if (await demoStore()?.assigned(churchId)) {
      const [person] = await this.loadActivePeople(churchId, [personId]);
      if (!person) return [];
      const permissions = await getDb().selectFrom("memberPermissions").selectAll()
        .where("churchId", "=", churchId)
        .where("memberId", "=", personId)
        .orderBy("action")
        .orderBy("emailNotification", "desc")
        .execute();
      return permissions.map((permission) => ({ ...permission, personName: person.displayName }));
    }
    return getDb().selectFrom("memberPermissions as mp")
      .innerJoin("people as p", (join) => join.onRef("p.id", "=", "mp.memberId").on((eb) => eb.or([eb(sql.ref<number>("p.removed"), "=", 0), eb("p.removed", "is", null)])))
      .selectAll("mp")
      .select("p.displayName as personName")
      .where("mp.churchId", "=", churchId)
      .where("mp.memberId", "=", personId)
      .orderBy("mp.action")
      .orderBy("mp.emailNotification", "desc")
      .execute();
  }

  public async loadPeopleByForm(churchId: string, formId: string) {
    if (await demoStore()?.assigned(churchId)) {
      const permissions = await getDb().selectFrom("memberPermissions").selectAll()
        .where("churchId", "=", churchId)
        .where("contentId", "=", formId)
        .execute();
      const byPerson = new Map<string, typeof permissions>();
      for (const permission of permissions) {
        if (!permission.memberId) continue;
        const key = permission.memberId.toLowerCase();
        if (!byPerson.has(key)) byPerson.set(key, []);
        byPerson.get(key).push(permission);
      }
      const people = await this.loadActivePeople(churchId, [...byPerson.keys()]);
      return people.flatMap((person) => {
        const personPermissions = byPerson.get(person.id.toLowerCase()) ?? [];
        return personPermissions.map((permission) => ({ ...permission, personName: person.displayName }));
      });
    }
    return getDb().selectFrom("memberPermissions as mp")
      .innerJoin("people as p", (join) => join.onRef("p.id", "=", "mp.memberId").on((eb) => eb.or([eb(sql.ref<number>("p.removed"), "=", 0), eb("p.removed", "is", null)])))
      .selectAll("mp")
      .select("p.displayName as personName")
      .where("mp.churchId", "=", churchId)
      .where("mp.contentId", "=", formId)
      .orderBy("p.lastName")
      .orderBy("p.firstName")
      .execute();
  }

  private async loadActivePeople(churchId: string, ids: string[]) {
    if (!ids.length || !ids[0]) return [];
    return withDemoChurch(churchId, () => getDb().selectFrom("people").select(["id", "displayName"])
      .where("churchId", "=", churchId)
      .where("id", "in", ids)
      .where((eb) => eb.or([eb("removed", "=", false), eb("removed", "is", null)]))
      .orderBy("lastName")
      .orderBy("firstName")
      .execute());
  }

  public saveAll(models: MemberPermission[]) {
    const promises: Promise<MemberPermission>[] = [];
    models.forEach((model) => { promises.push(this.save(model)); });
    return Promise.all(promises);
  }

  public insert(model: MemberPermission): Promise<MemberPermission> {
    return this.create(model);
  }

  protected rowToModel(row: MemberPermission): MemberPermission {
    return {
      id: row.id,
      churchId: row.churchId,
      memberId: row.memberId,
      contentType: row.contentType,
      contentId: row.contentId,
      action: row.action,
      personName: row.personName,
      emailNotification: row.emailNotification
    };
  }

  public convertToModel(_churchId: string, data: MemberPermission) {
    if (!data) return null;
    return this.rowToModel(data);
  }

  public convertAllToModel(_churchId: string, data: MemberPermission[]) {
    if (!Array.isArray(data)) return [];
    return data.map((d) => this.rowToModel(d));
  }
}
