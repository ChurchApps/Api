import { directoryTables } from "../../../shared/infrastructure/demo/directoryTables.js";
import { inPilot, reservedPilot } from "../../../shared/infrastructure/demo/productionPilot.js";
import { productionChurchStorageEnabled } from "../../../shared/infrastructure/demo/productionChurchStorage.js";
import { demoStore, registrationStore } from "../../../shared/infrastructure/demo/ChurchStore.js";
import { injectable } from "inversify";
import { sql } from "kysely";
import { withMembershipTransaction } from "../db/transaction.js";
import { getDb } from "../db/index.js";
import { UniqueIdHelper } from "@churchapps/apihelper";
import { Church, Api } from "../models/index.js";
import { loadDemoLinkedPerson } from "./UserChurchRepo.js";

@injectable()
export class ChurchRepo {
  public async save(model: Church, initializeDirectory?: (churchId: string) => Promise<void>) {
    return model.id ? this.update(model) : this.create(model, initializeDirectory);
  }

  private async create(church: Church, initializeDirectory?: (churchId: string) => Promise<void>): Promise<Church> {
    if (inPilot()) throw Error("Registration is disabled for the internal pilot account");
    church.id = UniqueIdHelper.shortId();
    const values = {
      id: church.id,
      name: church.name,
      subDomain: church.subDomain,
      registrationDate: sql<Date>`NOW()`,
      address1: church.address1,
      address2: church.address2,
      city: church.city,
      state: church.state,
      zip: church.zip,
      country: church.country,
      archivedDate: church.archivedDate,
      latitude: church.latitude,
      longitude: church.longitude,
      timeZone: church.timeZone,
      firstDayOfWeek: church.firstDayOfWeek
    };
    const store = registrationStore();
    if (store) {
      const churchId = church.id;
      // Provision before taking directory locks. Recheck the policy at commit so
      // pausing admissions also fences registrations already in flight.
      const admissions = async (lock: boolean) => {
        const { rows } = await sql<{ newChurchEngine: string }>`select newChurchEngine from ${directoryTables.settings} where id=1 ${lock ? sql`for update` : sql``}`.execute(getDb());
        const engine = rows[0]?.newChurchEngine;
        if (rows.length !== 1 || !store.allowsRegistrationEngine(engine)) throw new Error("Invalid church storage registration policy");
        return engine;
      };
      await store.run("", async () => {
        const engine = await admissions(false);
        if (engine !== "mysql") await store.provision(churchId, engine === "sqlite2");
        if (engine === "sqlite2" && initializeDirectory) {
          // Commit the new file's owner roles before publishing access to the file.
          await store.runOwned(churchId, () => withMembershipTransaction(() => initializeDirectory(churchId)));
        }
        await withMembershipTransaction(async () => {
          if (await admissions(true) !== engine) throw new Error("Church storage registration policy changed, retry registration");
          await getDb().insertInto("churches").values(values).execute();
          if (engine !== "mysql") await sql`insert into ${directoryTables.assignments} (churchId, engine) values (${churchId}, ${engine})`.execute(getDb());
          if (engine !== "sqlite2") await initializeDirectory?.(churchId);
        });
      });
    } else await getDb().insertInto("churches").values(values).execute();
    return church;
  }

  private async update(church: Church): Promise<Church> {
    await getDb().updateTable("churches").set({
      name: church.name,
      subDomain: church.subDomain,
      address1: church.address1,
      address2: church.address2,
      city: church.city,
      state: church.state,
      zip: church.zip,
      country: church.country,
      archivedDate: church.archivedDate,
      latitude: church.latitude,
      longitude: church.longitude,
      timeZone: church.timeZone,
      firstDayOfWeek: church.firstDayOfWeek
    }).where("id", "=", church.id).execute();
    return church;
  }

  // Server-admin only; deliberately outside save() so church admins can never approve themselves.
  public async setEmailApproved(id: string, approved: boolean) {
    await getDb().updateTable("churches").set({ emailApprovedDate: approved ? sql<Date>`NOW()` : null }).where("id", "=", id).execute();
  }

  public async setArchived(id: string, archivedDate: Date | null) {
    await getDb().updateTable("churches").set({ archivedDate }).where("id", "=", id).execute();
  }

  public async delete(_churchId: string, id: string) {
    await getDb().deleteFrom("churches").where("id", "=", id).execute();
  }

  public async load(_churchId: string, id: string) {
    return (await getDb().selectFrom("churches").selectAll().where("id", "=", id).executeTakeFirst()) ?? null;
  }

  public async loadCount() {
    const result = (await getDb().selectFrom("churches").select((eb) => eb.fn.countAll().as("count")).executeTakeFirst()) ?? null;
    return parseInt(String(result?.count || "0"), 10);
  }

  public async loadAll() {
    return getDb().selectFrom("churches").selectAll().where("archivedDate", "is", null).orderBy("name").execute();
  }

  public async search(name: string, includeArchived: boolean) {
    let query = getDb().selectFrom("churches").selectAll()
      .where((eb) => eb.or([
        eb("name", "like", "%" + name.trim().replace(/\s+/g, "%") + "%"),
        eb("id", "=", name.trim())
      ]));
    if (!includeArchived) query = query.where("archivedDate", "is", null);
    query = query.orderBy("name");
    if (name) query = query.limit(50);
    else query = query.limit(10);
    return query.execute();
  }

  public async loadContainingSubDomain(subDomain: string) {
    return getDb().selectFrom("churches").selectAll()
      .where("subDomain", "like", subDomain + "%")
      .where("archivedDate", "is", null)
      .execute();
  }

  public async loadBySubDomain(subDomain: string) {
    return (await getDb().selectFrom("churches").selectAll()
      .where("subDomain", "=", subDomain)
      .where("archivedDate", "is", null)
      .executeTakeFirst()) ?? null;
  }

  public async loadById(id: string) {
    return (await getDb().selectFrom("churches").selectAll().where("id", "=", id).executeTakeFirst()) ?? null;
  }

  public async loadByIds(ids: string[]) {
    if (!ids.length) return [];
    return getDb().selectFrom("churches").selectAll().where("id", "in", ids).orderBy("name").execute();
  }

  public async loadRecentByName(name: string, cutoff: Date) {
    return getDb().selectFrom("churches").selectAll().where("name", "=", name)
      .where("registrationDate", ">", cutoff).where("archivedDate", "is", null).execute();
  }

  public async loadForUser(userId: string, hydratePeople = true) {
    const store = demoStore();
    const personEngine = productionChurchStorageEnabled() ? sql`` : sql`AND s.engine IN ('sqlite', 'sqlite2')`;
    const links = getDb()
      .selectFrom("userChurches as uc")
      .innerJoin("churches as c", (join) =>
        join.onRef("c.id", "=", "uc.churchId").on("c.archivedDate", "is", null))
      .select([
        "c.id",
        "c.name",
        "c.subDomain",
        "c.archivedDate",
        "c.address1",
        "c.address2",
        "c.city",
        "c.state",
        "c.zip",
        "c.country",
        "c.registrationDate",
        "c.latitude",
        "c.longitude",
        "c.firstDayOfWeek",
        "uc.personId as linkedPersonId"
      ])
      .where("uc.userId", "=", userId);
    const rows = await (store?.sqliteDirectory
      ? links.select([sql<string>`null`.as("personId"), sql<string>`null`.as("membershipStatus")])
      : links.leftJoin("people as p", (join) => {
        const people = join.onRef("p.id", "=", "uc.personId").onRef("p.churchId", "=", "uc.churchId").on((eb) =>
          eb.or([eb("p.removed", "=", false), eb("p.removed", "is", null)]));
        return store ? people.on(sql<boolean>`NOT EXISTS (SELECT 1 FROM ${directoryTables.assignments} s WHERE s.churchId=uc.churchId ${personEngine})`) : people;
      }).select(["p.id as personId", "p.membershipStatus"]))
      .execute();
    const visibleRows = rows.filter((row) => !reservedPilot(row.id) || inPilot());
    return Promise.all(visibleRows.map(async (row) => {
      const apis: Api[] = [];
      if (hydratePeople && await store?.assigned(row.id)) {
        const person = await loadDemoLinkedPerson(row.id, row.linkedPersonId);
        row.personId = person?.id ?? null;
        row.membershipStatus = person?.membershipStatus ?? null;
      }
      const addChurch = {
        church: {
          id: row.id,
          name: row.name,
          subDomain: row.subDomain,
          archivedDate: row.archivedDate,
          address1: row.address1,
          address2: row.address2,
          city: row.city,
          state: row.state,
          zip: row.zip,
          country: row.country,
          firstDayOfWeek: row.firstDayOfWeek
        },
        person: {
          id: row.personId,
          membershipStatus: row.membershipStatus
        },
        apis
      };
      return hydratePeople ? addChurch : { ...addChurch, directoryPersonId: row.linkedPersonId };
    }));
  }

  public async getAbandoned(noMonths = 6) {
    const result = await sql<{ churchId: string }>`SELECT churchId FROM (SELECT churchId, MAX(lastAccessed) lastAccessed FROM userChurches GROUP BY churchId) groupedChurches WHERE lastAccessed <= DATE_SUB(NOW(), INTERVAL ${noMonths} MONTH)`.execute(getDb());
    return result.rows;
  }

  public async deleteAbandoned(noMonths = 7) {
    // Preserve the file assignment and public ownership for an eventual restore.
    if (demoStore()?.sqliteDirectory) {
      await sql`UPDATE churches SET archivedDate = NOW() WHERE archivedDate IS NULL AND id IN
        (SELECT churchId FROM userChurches GROUP BY churchId HAVING MAX(lastAccessed) <= DATE_SUB(NOW(), INTERVAL ${noMonths} MONTH))`.execute(getDb());
      return;
    }
    await sql`DELETE churches FROM churches LEFT JOIN (SELECT churchId, MAX(lastAccessed) lastAccessed FROM userChurches GROUP BY churchId) groupedChurches ON churches.id = groupedChurches.churchId WHERE groupedChurches.lastAccessed <= DATE_SUB(NOW(), INTERVAL ${noMonths} MONTH)`.execute(getDb());
  }

  protected rowToModel(row: Church): Church {
    return {
      id: row.id,
      name: row.name,
      address1: row.address1,
      address2: row.address2,
      city: row.city,
      state: row.state,
      zip: row.zip,
      country: row.country,
      registrationDate: row.registrationDate,
      subDomain: row.subDomain,
      archivedDate: row.archivedDate,
      emailApprovedDate: row.emailApprovedDate,
      latitude: row.latitude,
      longitude: row.longitude,
      timeZone: row.timeZone,
      firstDayOfWeek: row.firstDayOfWeek
    };
  }

  public convertToModel(data: Church) {
    if (!data) return null;
    return this.rowToModel(data);
  }

  public convertAllToModel(data: Church[]) {
    if (!Array.isArray(data)) return [];
    return data.map((d) => this.rowToModel(d));
  }
}
