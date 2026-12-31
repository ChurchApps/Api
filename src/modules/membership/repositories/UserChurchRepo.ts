import { inPilot, pilotUser, reservedPilot } from "../../../shared/infrastructure/demo/productionPilot.js";
import { injectable } from "inversify";
import { sql } from "kysely";
import { getDb } from "../db/index.js";
import { UniqueIdHelper } from "@churchapps/apihelper";
import { UserChurch } from "../models/index.js";
import { demoStore } from "../../../shared/infrastructure/demo/ChurchStore.js";

export async function loadDemoLinkedPerson(churchId: string, personId: string) {
  const store = demoStore();
  return store.run(churchId, async () => {
    if (!store.current()?.sqlite) throw new Error("Demo church storage assignment changed");
    if (!personId) return null;
    return getDb().selectFrom("people").select(["id", "firstName", "lastName", "displayName", "membershipStatus"])
      .where("churchId", "=", churchId).where("id", "=", personId)
      .where((eb) => eb.or([eb("removed", "=", false), eb("removed", "is", null)]))
      .executeTakeFirst();
  });
}

export interface UserChurchSummary {
  id: string;
  userId: string;
  personId: string;
  // Never set by loadForUser; optional so callers that fall back to it keep compiling.
  churchId?: string;
  church: { id: string; name: string; subDomain: string };
  person: { id: string; name: { first: string; last: string; display: string } } | null;
}

@injectable()
export class UserChurchRepo {
  public async save(model: UserChurch) {
    if (reservedPilot(model.churchId) && model.userId !== pilotUser) throw Error("Internal pilot membership only");
    return model.id ? this.update(model) : this.create(model);
  }

  private async create(userChurch: UserChurch): Promise<UserChurch> {
    userChurch.id = UniqueIdHelper.shortId();
    userChurch.lastAccessed = new Date();
    await getDb().insertInto("userChurches").values({
      id: userChurch.id,
      churchId: userChurch.churchId,
      userId: userChurch.userId,
      personId: userChurch.personId,
      lastAccessed: userChurch.lastAccessed
    }).execute();
    return userChurch;
  }

  private async update(userChurch: UserChurch): Promise<UserChurch> {
    await getDb().updateTable("userChurches").set({
      userId: userChurch.userId,
      personId: userChurch.personId,
      lastAccessed: userChurch.lastAccessed
    }).where("id", "=", userChurch.id).where("churchId", "=", userChurch.churchId).execute();
    return userChurch;
  }

  public async delete(userId: string): Promise<void> {
    await getDb().deleteFrom("userChurches").where("userId", "=", userId).execute();
  }

  public async deleteRecord(userId: string, churchId: string, personId: string) {
    await getDb().deleteFrom("userChurches")
      .where("userId", "=", userId)
      .where("churchId", "=", churchId)
      .where("personId", "=", personId)
      .execute();
  }

  public async load(userChurchId: string): Promise<UserChurch> {
    return (await getDb().selectFrom("userChurches").selectAll().where("id", "=", userChurchId).executeTakeFirst()) ?? null;
  }

  public async loadByUserId(userId: string, churchId: string) {
    return (await getDb().selectFrom("userChurches").selectAll()
      .where("userId", "=", userId)
      .where("churchId", "=", churchId)
      .executeTakeFirst()) ?? null;
  }

  public async loadByPersonId(personId: string, churchId: string) {
    return (await getDb().selectFrom("userChurches as uc")
      .innerJoin("users as u", "u.id", "uc.userId")
      .selectAll("uc")
      .select("u.email")
      .where("uc.personId", "=", personId)
      .where("uc.churchId", "=", churchId)
      .executeTakeFirst()) ?? null;
  }

  /** The logins that open any of these people. */
  public async loadLinks(churchId: string, personIds: string[]): Promise<{ userId: string; personId: string }[]> {
    if (!personIds.length) return [];
    return getDb().selectFrom("userChurches").select(["userId", "personId"])
      .where("churchId", "=", churchId)
      .where("personId", "in", personIds)
      .execute();
  }

  // Every login linked to a person in the church, oldest account first. Both tables live in the shared directory.
  public async loadLoginsForChurch(churchId: string): Promise<{ personId: string; email: string; registrationDate: Date }[]> {
    return getDb().selectFrom("userChurches as uc")
      .innerJoin("users as u", "u.id", "uc.userId")
      .select(["uc.personId", "u.email", "u.registrationDate"])
      .where("uc.churchId", "=", churchId)
      .where("uc.personId", "is not", null)
      .orderBy("u.registrationDate", "asc")
      .execute();
  }

  public async loadForUser(userId: string): Promise<UserChurchSummary[]> {
    const store = demoStore();
    const links = getDb().selectFrom("userChurches as uc")
      .innerJoin("churches as c", (join) => join.onRef("c.id", "=", "uc.churchId").on("c.archivedDate", "is", null))
      .selectAll("uc")
      .select(["c.id as churchId", "c.name as churchName", "c.subDomain"])
      .where("uc.userId", "=", userId);
    const rows = await (store?.sqliteDirectory
      ? links.select([sql<string>`null`.as("activePersonId"), sql<string>`null`.as("firstName"), sql<string>`null`.as("lastName"), sql<string>`null`.as("displayName")])
      : links.leftJoin("people as p", (join) => join.onRef("p.id", "=", "uc.personId").onRef("p.churchId", "=", "uc.churchId").on((eb) =>
        eb.or([eb("p.removed", "=", sql<boolean>`${0}`), eb("p.removed", "is", null)])))
        .select(["p.id as activePersonId", "p.firstName", "p.lastName", "p.displayName"]))
      .execute();
    const visibleRows = rows.filter((row) => !reservedPilot(row.churchId) || inPilot());
    return Promise.all(visibleRows.map(async (row) => {
      if (await store?.assigned(row.churchId)) {
        const person = await loadDemoLinkedPerson(row.churchId, row.personId);
        row.activePersonId = person?.id ?? null;
        row.firstName = person?.firstName ?? null;
        row.lastName = person?.lastName ?? null;
        row.displayName = person?.displayName ?? null;
      }
      return {
        id: row.id,
        userId: row.userId,
        personId: row.activePersonId,
        church: {
          id: row.churchId,
          name: row.churchName,
          subDomain: row.subDomain
        },
        person: row.activePersonId
          ? {
            id: row.activePersonId,
            name: {
              first: row.firstName,
              last: row.lastName,
              display: row.displayName
            }
          }
          : null
      };
    }));
  }

  public async loadAll(churchId: string) {
    return getDb().selectFrom("userChurches").selectAll().where("churchId", "=", churchId).execute();
  }

  public saveAll(models: UserChurch[]) {
    return Promise.all(models.map(model => this.save(model)));
  }

  public insert(model: UserChurch): Promise<UserChurch> {
    return this.create(model);
  }

  protected rowToModel(row: UserChurch): UserChurch {
    return {
      id: row.id,
      userId: row.userId,
      churchId: row.churchId,
      personId: row.personId,
      lastAccessed: row.lastAccessed
    };
  }

  public convertToModel(_churchId: string, data: UserChurch) {
    if (!data) return null;
    return this.rowToModel(data);
  }

  public convertAllToModel(_churchId: string, data: UserChurch[]) {
    if (!Array.isArray(data)) return [];
    return data.map((d) => this.rowToModel(d));
  }
}
