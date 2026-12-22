import { sql } from "kysely";
import { UniqueIdHelper } from "@churchapps/apihelper";
import { DateHelper } from "../../../shared/helpers/DateHelper.js";
import { CalendarDateSql } from "../../../shared/helpers/CalendarDateSql.js";
import { getDb } from "../db/index.js";
import { Visit } from "../models/index.js";
import type { CheckinDays } from "../helpers/CheckinDays.js";

// A visits table row (SELECT * / v.*): a Visit without the nested visitSessions.
export type VisitRow = Omit<Visit, "visitSessions">;

export class VisitRepo {
  public async save(model: Visit) {
    return model.id ? this.update(model) : this.create(model);
  }

  private async create(model: Visit): Promise<Visit> {
    model.id = UniqueIdHelper.shortId();
    const visitDate = model.visitDate ? DateHelper.toMysqlDateOnly(model.visitDate) : null;
    const checkinTime = model.checkinTime ? DateHelper.toMysqlDate(model.checkinTime) : null;
    await getDb().insertInto("visits").values({
      id: model.id,
      churchId: model.churchId,
      personId: model.personId,
      serviceId: model.serviceId,
      groupId: model.groupId,
      visitDate: visitDate,
      checkinTime: checkinTime,
      addedBy: model.addedBy,
      securityCode: model.securityCode,
      checkinType: model.checkinType,
      checkedInById: model.checkedInById
    }).execute();
    return model;
  }

  private async update(model: Visit): Promise<Visit> {
    const visitDate = model.visitDate ? DateHelper.toMysqlDateOnly(model.visitDate) : null;
    const checkinTime = model.checkinTime ? DateHelper.toMysqlDate(model.checkinTime) : null;
    await getDb().updateTable("visits").set({
      personId: model.personId,
      serviceId: model.serviceId,
      groupId: model.groupId,
      visitDate: visitDate,
      checkinTime: checkinTime,
      addedBy: model.addedBy,
      securityCode: model.securityCode,
      checkinType: model.checkinType ?? null,
      checkedInById: model.checkedInById ?? null
    }).where("id", "=", model.id)
      .where("churchId", "=", model.churchId)
      .execute();
    return model;
  }

  public async delete(churchId: string, id: string) {
    await getDb().deleteFrom("visits").where("id", "=", id).where("churchId", "=", churchId).execute();
  }

  public async load(churchId: string, id: string) {
    return (await getDb().selectFrom("visits").selectAll().where("id", "=", id).where("churchId", "=", churchId).executeTakeFirst()) ?? null;
  }

  public async loadAll(churchId: string) {
    return getDb().selectFrom("visits").selectAll().where("churchId", "=", churchId).execute();
  }

  public async loadAllByDate(churchId: string, startDate: Date, endDate: Date) {
    const start = DateHelper.toMysqlDateOnly(startDate);
    const end = DateHelper.toMysqlDateOnly(endDate);
    const rows = await sql<VisitRow>`SELECT * FROM visits WHERE churchId=${churchId} AND ${CalendarDateSql.between("visitDate", start, end)}`.execute(getDb());
    return rows.rows;
  }

  public async loadForSessionPerson(churchId: string, sessionId: string, personId: string) {
    const rows = await sql<VisitRow>`SELECT v.* FROM sessions s LEFT OUTER JOIN serviceTimes st on st.id = s.serviceTimeId INNER JOIN visits v on(v.serviceId = st.serviceId or v.groupId = s.groupId) and ${CalendarDateSql.sameDay("v.visitDate", "s.sessionDate")} WHERE v.churchId=${churchId} AND s.id = ${sessionId} AND v.personId=${personId} LIMIT 1`.execute(getDb());
    return rows.rows.length > 0 ? rows.rows[0] : null;
  }

  public async loadByServiceDatePeopleIds(churchId: string, serviceId: string, visitDate: Date, peopleIds: string[]) {
    const vsDate = DateHelper.toMysqlDateOnly(visitDate);
    const rows = await sql<VisitRow>`SELECT * FROM visits WHERE churchId=${churchId} AND serviceId = ${serviceId} AND ${CalendarDateSql.on("visitDate", vsDate)} AND personId IN (${sql.join(peopleIds)})`.execute(getDb());
    return rows.rows;
  }

  // The latest date, up to and including today, that any of these people attended the service.
  public async loadLastLoggedDate(churchId: string, serviceId: string, peopleIds: string[], today: string) {
    const rows = await sql<{ visitDate: Date | string | null }>`SELECT max(visitDate) as visitDate FROM visits WHERE churchId=${churchId} AND serviceId = ${serviceId} AND visitDate < ${this.dayAfter(today)} AND personId IN (${sql.join(peopleIds)})`.execute(getDb());
    const visitDate = rows.rows[0]?.visitDate;
    // SQLite aggregates return a DATE as text without column type metadata.
    if (typeof visitDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(visitDate)) {
      return new Date(visitDate + "T00:00:00");
    }
    return visitDate ? new Date(visitDate) : null;
  }

  public async loadByIds(churchId: string, ids: string[]) {
    return getDb().selectFrom("visits").selectAll().where("churchId", "=", churchId).where("id", "in", ids).execute();
  }

  public async loadByCodeToday(churchId: string, code: string, days: CheckinDays) {
    const { from, until } = days.range;
    const rows = await sql<VisitRow>`SELECT * FROM visits WHERE churchId=${churchId} AND visitDate >= ${from} AND visitDate < ${until} AND UPPER(securityCode)=UPPER(${code}) AND checkoutTime IS NULL`.execute(getDb());
    return rows.rows.filter((row) => days.isCurrent(row));
  }

  public async stationVisits(churchId: string, serviceId: string, date: string) {
    // Include completed pickups in history, but never send pickup codes to the dashboard.
    const result = await sql<VisitRow>`SELECT id, personId, checkinTime, checkoutTime, checkedOutBy, checkinType
      FROM visits WHERE churchId=${churchId} AND serviceId=${serviceId} AND ${CalendarDateSql.on("visitDate", date)}
      ORDER BY checkinTime DESC, id`.execute(getDb());
    return result.rows;
  }

  public async correctType(churchId: string, visitId: string, from: string, to: string) {
    const result = await getDb().updateTable("visits").set({ checkinType: to })
      .where("churchId", "=", churchId).where("id", "=", visitId)
      .where("checkoutTime", "is", null)
      .where(eb => from === "member" ? eb.or([eb("checkinType", "is", null), eb("checkinType", "=", from)]) : eb("checkinType", "=", from))
      .executeTakeFirst();
    return Number(result.numUpdatedRows) === 1;
  }

  public async moveRoom(churchId: string, visitId: string, linkId: string, from: string, to: string) {
    const result = await getDb().updateTable("visitSessions").set({ sessionId: to })
      .where("churchId", "=", churchId).where("id", "=", linkId).where("sessionId", "=", from)
      .where("visitId", "in", getDb().selectFrom("visits").select("id").where("id", "=", visitId)
        .where("churchId", "=", churchId).where("checkoutTime", "is", null))
      .executeTakeFirst();
    return Number(result.numUpdatedRows) === 1;
  }

  public async loadActiveTodayByPeople(churchId: string, personIds: string[], days: CheckinDays) {
    if (personIds.length === 0) return [];
    const { from, until } = days.range;
    const rows = await sql<VisitRow>`SELECT * FROM visits WHERE churchId=${churchId} AND visitDate >= ${from} AND visitDate < ${until} AND personId IN (${sql.join(personIds)}) AND checkoutTime IS NULL`.execute(getDb());
    return rows.rows.filter((row) => days.isCurrent(row));
  }

  public async checkout(churchId: string, visitIds: string[], checkedOutBy?: string, checkedOutById?: string) {
    await getDb().updateTable("visits").set({
      checkoutTime: DateHelper.toMysqlDate(new Date()),
      checkedOutBy,
      checkedOutById
    }).where("churchId", "=", churchId)
      .where("id", "in", visitIds)
      .execute();
  }

  public async loadForPerson(churchId: string, personId: string) {
    return getDb().selectFrom("visits").selectAll().where("churchId", "=", churchId).where("personId", "=", personId).execute();
  }

  public async loadPersonIdsAbsentSince(churchId: string, since: Date): Promise<string[]> {
    const cutoff = DateHelper.toMysqlDateOnly(since);
    const rows = await sql<{ personId: string }>`SELECT personId FROM visits WHERE churchId=${churchId} GROUP BY personId HAVING MAX(visitDate) < ${cutoff}`.execute(getDb());
    return rows.rows.map((r) => r.personId);
  }

  public async loadConsecutiveWeekStreaks(churchId: string, personIds: string[], currentDate: Date): Promise<Record<string, number>> {
    if (personIds.length === 0) return {};
    const yearWeek = sql`CAST(strftime('%G%V', visitDate) AS INTEGER)`;
    const rows = await sql<{ personId: string; yw: number }>`SELECT personId, ${yearWeek} AS yw FROM visits WHERE churchId = ${churchId} AND personId IN (${sql.join(personIds)}) GROUP BY personId, yw ORDER BY personId, yw DESC`.execute(getDb());
    const data = rows.rows;

    const byPerson: Record<string, number[]> = {};
    for (const row of data) {
      if (!byPerson[row.personId]) byPerson[row.personId] = [];
      byPerson[row.personId].push(row.yw);
    }

    const currentYw = this.getIsoYearWeek(currentDate);
    const result: Record<string, number> = {};
    for (const personId of personIds) {
      const weeks = byPerson[personId] || [];
      result[personId] = this.countConsecutiveWeeks(weeks, currentYw);
    }
    return result;
  }

  private getIsoYearWeek(date: Date): number {
    const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
    d.setUTCDate(d.getUTCDate() + 4 - (d.getUTCDay() || 7));
    const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
    const weekNo = Math.ceil((((d.getTime() - yearStart.getTime()) / 86400000) + 1) / 7);
    return d.getUTCFullYear() * 100 + weekNo;
  }

  private countConsecutiveWeeks(sortedWeeksDesc: number[], currentYw: number): number {
    if (sortedWeeksDesc.length === 0 || sortedWeeksDesc[0] !== currentYw) return 0;
    let streak = 1;
    let expectedYw = currentYw;
    for (let i = 1; i < sortedWeeksDesc.length; i++) {
      expectedYw = this.previousIsoWeek(expectedYw);
      if (sortedWeeksDesc[i] === expectedYw) streak++;
      else break;
    }
    return streak;
  }

  private previousIsoWeek(yw: number): number {
    const year = Math.floor(yw / 100);
    const week = yw % 100;
    if (week > 1) return year * 100 + (week - 1);
    const dec28 = new Date(Date.UTC(year - 1, 11, 28));
    dec28.setUTCDate(dec28.getUTCDate() + 4 - (dec28.getUTCDay() || 7));
    const lastYearStart = new Date(Date.UTC(dec28.getUTCFullYear(), 0, 1));
    const lastWeek = Math.ceil((((dec28.getTime() - lastYearStart.getTime()) / 86400000) + 1) / 7);
    return (year - 1) * 100 + lastWeek;
  }

  public convertToModel(_churchId: string, data: VisitRow): Visit {
    return this.rowToModel(data);
  }

  public convertAllToModel(_churchId: string, data: VisitRow[]): Visit[] {
    return data.map((row) => this.rowToModel(row));
  }

  protected rowToModel(row: VisitRow): Visit {
    return {
      id: row.id,
      personId: row.personId,
      serviceId: row.serviceId,
      groupId: row.groupId,
      visitDate: row.visitDate,
      checkinTime: row.checkinTime,
      securityCode: row.securityCode,
      checkoutTime: row.checkoutTime,
      checkedOutBy: row.checkedOutBy,
      checkedOutById: row.checkedOutById,
      checkinType: row.checkinType,
      checkedInById: row.checkedInById
    };
  }

  public async countActiveByGroupToday(churchId: string, groupIds: string[], today: string, excludePersonIds: string[] = []): Promise<{ groupId: string; total: number; volunteers: number; guests: number }[]> {
    if (groupIds.length === 0) return [];
    const excludeClause = excludePersonIds.length > 0 ? sql`AND v.personId NOT IN (${sql.join(excludePersonIds)})` : sql``;
    const rows = await sql<{ groupId: string; total: number | string | null; volunteers: number | string | null; guests: number | string | null }>`
      SELECT s.groupId AS groupId,
        COUNT(*) AS total,
        SUM(CASE WHEN v.checkinType = 'volunteer' THEN 1 ELSE 0 END) AS volunteers,
        SUM(CASE WHEN v.checkinType = 'guest' THEN 1 ELSE 0 END) AS guests
      FROM sessions s
      INNER JOIN visitSessions vs ON vs.sessionId = s.id
      INNER JOIN visits v ON v.id = vs.visitId
      WHERE s.churchId = ${churchId} AND s.groupId IN (${sql.join(groupIds)})
        AND s.sessionDate >= ${today} AND s.sessionDate < ${this.dayAfter(today)} AND v.checkoutTime IS NULL ${excludeClause}
      GROUP BY s.groupId
    `.execute(getDb());
    return rows.rows.map((r) => ({ groupId: r.groupId, total: Number(r.total ?? 0), volunteers: Number(r.volunteers ?? 0), guests: Number(r.guests ?? 0) }));
  }

  public async loadActiveByServiceToday(churchId: string, serviceId: string, days: CheckinDays) {
    const { from, until } = days.range;
    const rows = await sql<VisitRow>`SELECT * FROM visits WHERE churchId=${churchId} AND serviceId=${serviceId} AND visitDate >= ${from} AND visitDate < ${until} AND checkoutTime IS NULL`.execute(getDb());
    return rows.rows.filter((row) => days.isCurrent(row));
  }

  // Date only: "2026-01-05 00:00:00" would sort after a stored "2026-01-05" and let the next day in.
  private dayAfter(day: string) {
    return DateHelper.addDays(day, 1).substring(0, 10);
  }
}
