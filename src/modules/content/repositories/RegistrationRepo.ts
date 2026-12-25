import { DateHelper, UniqueIdHelper } from "@churchapps/apihelper";
import { sql } from "kysely";
import { getDb } from "../db/index.js";
import { Registration } from "../models/index.js";
import { injectable } from "inversify";
import { hasAffectedRows } from "./hasAffectedRows.js";

// Event capacity counts people, not sign-ups. Places taken by the registration aliased r; see helpers/registrationPeople.ts.
const peopleSql = sql<number>`(SELECT COUNT(*) + CASE WHEN COUNT(*)=0 OR (r.personId IS NOT NULL AND SUM(CASE WHEN m.personId IS NULL OR m.personId=r.personId THEN 1 ELSE 0 END)=0) THEN 1 ELSE 0 END FROM registrationMembers m WHERE m.registrationId=r.id AND m.churchId=r.churchId)`;

// People on the event's active sign-ups, plus those on one more registration that is about to become active.
const takenSql = (churchId: string, eventId: string, plusRegistrationId = "") => sql<number>`(SELECT COALESCE(SUM(n), 0) FROM (SELECT ${peopleSql} AS n FROM registrations r WHERE r.churchId=${churchId} AND r.eventId=${eventId} AND (r.status IN ('pending','confirmed') OR r.id=${plusRegistrationId})) AS used)`;

@injectable()
export class RegistrationRepo {
  public async save(model: Registration) {
    return model.id ? this.update(model) : this.create(model);
  }

  private toRow(model: Registration) {
    const registeredDate = model.registeredDate ? DateHelper.toMysqlDate(model.registeredDate) : model.registeredDate;
    const cancelledDate = model.cancelledDate ? DateHelper.toMysqlDate(model.cancelledDate) : model.cancelledDate;
    const waitlistNotifiedDate = model.waitlistNotifiedDate ? DateHelper.toMysqlDate(model.waitlistNotifiedDate) : model.waitlistNotifiedDate;
    return {
      eventId: model.eventId,
      personId: model.personId,
      householdId: model.householdId,
      status: model.status,
      formSubmissionId: model.formSubmissionId,
      notes: model.notes,
      registeredDate,
      cancelledDate,
      totalAmount: model.totalAmount ?? null,
      amountPaid: model.amountPaid ?? 0,
      couponId: model.couponId ?? null,
      waitlistNotifiedDate: waitlistNotifiedDate ?? null
    };
  }

  private async create(model: Registration): Promise<Registration> {
    model.id = UniqueIdHelper.shortId();
    await getDb().insertInto("registrations").values({ id: model.id, churchId: model.churchId, ...this.toRow(model) }).execute();
    return model;
  }

  private async update(model: Registration): Promise<Registration> {
    await getDb().updateTable("registrations").set(this.toRow(model)).where("id", "=", model.id).where("churchId", "=", model.churchId).execute();
    return model;
  }

  public async delete(churchId: string, id: string) {
    await getDb().deleteFrom("registrations").where("id", "=", id).where("churchId", "=", churchId).execute();
  }

  public async load(churchId: string, id: string): Promise<Registration | undefined> {
    return (await getDb().selectFrom("registrations").selectAll().where("id", "=", id).where("churchId", "=", churchId).executeTakeFirst()) ?? null;
  }

  public async loadAll(churchId: string): Promise<Registration[]> {
    return getDb().selectFrom("registrations").selectAll().where("churchId", "=", churchId).execute();
  }

  public async loadForEvent(churchId: string, eventId: string): Promise<Registration[]> {
    return getDb().selectFrom("registrations").selectAll()
      .where("churchId", "=", churchId)
      .where("eventId", "=", eventId)
      .orderBy("registeredDate").execute();
  }

  public async loadForPerson(churchId: string, personId: string): Promise<Registration[]> {
    return getDb().selectFrom("registrations").selectAll()
      .where("churchId", "=", churchId)
      .where("personId", "=", personId)
      .orderBy("registeredDate", "desc").execute();
  }

  public async loadForHousehold(churchId: string, householdId: string): Promise<Registration[]> {
    return getDb().selectFrom("registrations").selectAll()
      .where("churchId", "=", churchId)
      .where("householdId", "=", householdId)
      .orderBy("registeredDate", "desc").execute();
  }

  // Of the given people, those already on a non-cancelled registration for the event, as registrant or attendee.
  public async loadRegisteredPersonIds(churchId: string, eventId: string, personIds: string[], excludeRegistrationId?: string): Promise<string[]> {
    if (personIds.length === 0) return [];
    let registrations = getDb().selectFrom("registrations as r")
      .where("r.churchId", "=", churchId)
      .where("r.eventId", "=", eventId)
      .where("r.status", "<>", "cancelled");
    if (excludeRegistrationId) registrations = registrations.where("r.id", "<>", excludeRegistrationId);

    const registrants = registrations.select("r.personId").where("r.personId", "in", personIds);
    const attendees = registrations.innerJoin("registrationMembers as m", (join) => join
      .onRef("m.registrationId", "=", "r.id")
      .onRef("m.churchId", "=", "r.churchId"))
      .select("m.personId")
      .where("m.personId", "in", personIds);
    const rows = await registrants.unionAll(attendees).execute();
    return [...new Set(rows.map((r) => r.personId).filter((id): id is string => !!id))];
  }

  // People on active sign-ups, the number event capacity limits.
  public async countActiveForEvent(churchId: string, eventId: string): Promise<number> {
    const result = await sql<{ cnt: number | string }>`SELECT ${takenSql(churchId, eventId)} AS cnt`.execute(getDb());
    return Number(result.rows[0]?.cnt) || 0;
  }

  // People on one sign-up, whatever its status.
  public async countPeople(churchId: string, id: string): Promise<number> {
    const result = await sql<{ n: number | string }>`SELECT ${peopleSql} AS n FROM registrations r WHERE r.churchId=${churchId} AND r.id=${id}`.execute(getDb());
    return Number(result.rows[0]?.n) || 0;
  }

  public async countActiveForCoupon(churchId: string, couponId: string): Promise<number> {
    const result = await getDb().selectFrom("registrations")
      .select(sql<number>`COUNT(*)`.as("cnt"))
      .where("churchId", "=", churchId)
      .where("couponId", "=", couponId)
      .where("status", "in", ["pending", "confirmed"])
      .executeTakeFirst();
    return result?.cnt || 0;
  }

  // people = how many places this sign-up takes. Its attendee rows are saved next, so the caller runs both in one transaction.
  public async atomicInsertWithCapacityCheck(registration: Registration, capacity: number | null, people: number): Promise<boolean> {
    const id = registration.id || UniqueIdHelper.shortId();
    const registeredDate = registration.registeredDate ? DateHelper.toMysqlDate(registration.registeredDate) : registration.registeredDate;

    const values = {
      id,
      churchId: registration.churchId,
      eventId: registration.eventId,
      personId: registration.personId || null,
      householdId: registration.householdId || null,
      status: registration.status || "confirmed",
      formSubmissionId: registration.formSubmissionId || null,
      notes: registration.notes || null,
      registeredDate: registeredDate || null,
      cancelledDate: registration.cancelledDate || null,
      totalAmount: registration.totalAmount ?? null,
      amountPaid: registration.amountPaid ?? 0,
      couponId: registration.couponId || null,
      waitlistNotifiedDate: registration.waitlistNotifiedDate || null
    };

    if (capacity == null) {
      await getDb().insertInto("registrations").values(values).execute();
      registration.id = id;
      return true;
    }

    const result = await sql`
      INSERT INTO registrations (
        id, churchId, eventId, personId, householdId, status, formSubmissionId, notes,
        registeredDate, cancelledDate, totalAmount, amountPaid, couponId, waitlistNotifiedDate
      )
      SELECT
        ${values.id}, ${values.churchId}, ${values.eventId}, ${values.personId}, ${values.householdId}, ${values.status}, ${values.formSubmissionId}, ${values.notes},
        ${values.registeredDate}, ${values.cancelledDate}, ${values.totalAmount}, ${values.amountPaid}, ${values.couponId}, ${values.waitlistNotifiedDate}
      FROM dual
      WHERE ${takenSql(registration.churchId, registration.eventId)} + ${people} <= ${capacity}`.execute(getDb());
    if (!hasAffectedRows(result)) return false;
    registration.id = id;
    return true;
  }

  // Flips a cancelled registration back to active only while the event still has room for everyone on it.
  public async restoreWithCapacityCheck(churchId: string, id: string, eventId: string, status: string, capacity: number | null): Promise<boolean> {
    const cap = capacity ?? Number.MAX_SAFE_INTEGER;
    const result = await sql`UPDATE registrations SET status=${status}, cancelledDate=NULL
      WHERE id=${id} AND churchId=${churchId} AND status='cancelled'
      AND ${takenSql(churchId, eventId, id)} <= ${cap}`.execute(getDb());
    return hasAffectedRows(result);
  }

  // Compare-and-set so two payments or refunds recorded at once can't overwrite each other's amountPaid.
  public async updatePaidIfUnchanged(churchId: string, id: string, expected: Pick<Registration, "amountPaid" | "status">, next: Pick<Registration, "amountPaid" | "status">): Promise<boolean> {
    const result = await getDb().updateTable("registrations")
      .set({ amountPaid: next.amountPaid, status: next.status })
      .where("id", "=", id)
      .where("churchId", "=", churchId)
      .where("amountPaid", "=", Number(expected.amountPaid) || 0)
      .where("status", "=", expected.status)
      .executeTakeFirst();
    return Number(result?.numUpdatedRows ?? 0) > 0;
  }

  // Promotes the named sign-up, or else the longest-waiting one that fits in the open places.
  public async promoteFromWaitlist(churchId: string, eventId: string, capacity: number | null, registrationId?: string): Promise<Registration | null> {
    let query = getDb().selectFrom("registrations").selectAll()
      .where("churchId", "=", churchId)
      .where("eventId", "=", eventId)
      .where("status", "=", "waitlisted");
    if (registrationId) query = query.where("id", "=", registrationId);
    const waiting = await query.orderBy("registeredDate").execute();
    if (waiting.length === 0) return null;

    const cap = capacity ?? Number.MAX_SAFE_INTEGER;
    if (await this.countActiveForEvent(churchId, eventId) >= cap) return null;
    for (const candidate of waiting) {
      const status = Number(candidate.totalAmount || 0) - Number(candidate.amountPaid || 0) > 0 ? "pending" : "confirmed";
      const result = await sql`UPDATE registrations SET status=${status}, waitlistNotifiedDate=NOW()
      WHERE id=${candidate.id} AND churchId=${churchId} AND status='waitlisted'
      AND ${takenSql(churchId, eventId, candidate.id)} <= ${cap}`.execute(getDb());
      if (hasAffectedRows(result)) return { ...candidate, status, waitlistNotifiedDate: new Date() };
    }
    return null;
  }

  public convertToModel(_churchId: string, data: Registration) { return data; }
  public convertAllToModel(_churchId: string, data: Registration[]) { return data || []; }
}
