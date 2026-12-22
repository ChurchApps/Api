import { injectable } from "inversify";
import { sql } from "kysely";
import { UniqueIdHelper } from "@churchapps/apihelper";
import { getDb } from "../db/index.js";
import { CalendarDateSql } from "../../../shared/helpers/CalendarDateSql.js";
import { Visit, VisitSession } from "../models/index.js";
import type { VisitRow } from "./VisitRepo.js";

// The visit columns loadForSession joins onto each visitSessions row and nests under `visit`.
type VisitDetail = Pick<Visit, "personId" | "checkinType" | "checkinTime" | "checkoutTime" | "checkedOutBy" | "checkedInById">;

// A visitSessions row, optionally joined with the visit's details (loadForSession).
export type VisitSessionRow = Omit<VisitSession, "visit" | "session"> & VisitDetail;

@injectable()
export class VisitSessionRepo {
  public async save(model: VisitSession) {
    return model.id ? this.update(model) : this.create(model);
  }

  private async create(model: VisitSession): Promise<VisitSession> {
    model.id = UniqueIdHelper.shortId();
    await getDb().insertInto("visitSessions").values({
      id: model.id,
      churchId: model.churchId,
      visitId: model.visitId,
      sessionId: model.sessionId
    }).execute();
    return model;
  }

  private async update(model: VisitSession): Promise<VisitSession> {
    await getDb().updateTable("visitSessions").set({
      visitId: model.visitId,
      sessionId: model.sessionId
    }).where("id", "=", model.id)
      .where("churchId", "=", model.churchId)
      .execute();
    return model;
  }

  public async delete(churchId: string, id: string) {
    await getDb().deleteFrom("visitSessions").where("id", "=", id).where("churchId", "=", churchId).execute();
  }

  public async load(churchId: string, id: string) {
    return (await getDb().selectFrom("visitSessions").selectAll().where("id", "=", id).where("churchId", "=", churchId).executeTakeFirst()) ?? null;
  }

  public async loadAll(churchId: string) {
    return getDb().selectFrom("visitSessions").selectAll().where("churchId", "=", churchId).execute();
  }

  public async loadByVisitIdSessionId(churchId: string, visitId: string, sessionId: string) {
    return (await getDb().selectFrom("visitSessions").selectAll()
      .where("churchId", "=", churchId)
      .where("visitId", "=", visitId)
      .where("sessionId", "=", sessionId)
      .limit(1)
      .executeTakeFirst()) ?? null;
  }

  public async loadByVisitIds(churchId: string, visitIds: string[]) {
    if (visitIds.length === 0) return [];
    return getDb().selectFrom("visitSessions").selectAll()
      .where("churchId", "=", churchId)
      .where("visitId", "in", visitIds)
      .execute();
  }

  public async loadByVisitId(churchId: string, visitId: string) {
    return getDb().selectFrom("visitSessions").selectAll()
      .where("churchId", "=", churchId)
      .where("visitId", "=", visitId)
      .execute();
  }

  public async loadForSessionPerson(churchId: string, sessionId: string, personId: string) {
    const rows = await sql<VisitRow>`SELECT v.* FROM sessions s LEFT OUTER JOIN serviceTimes st on st.id = s.serviceTimeId INNER JOIN visits v on(v.serviceId = st.serviceId or v.groupId = s.groupId) and ${CalendarDateSql.sameDay("v.visitDate", "s.sessionDate")} WHERE v.churchId=${churchId} AND s.id = ${sessionId} AND v.personId=${personId} LIMIT 1`.execute(getDb());
    return rows.rows.length > 0 ? rows.rows[0] : null;
  }

  // Every record a person has for a session, across all of that person's visits.
  public async loadForSessionPersonAll(churchId: string, sessionId: string, personId: string) {
    const rows = await sql<VisitSessionRow>`SELECT vs.* FROM visitSessions vs INNER JOIN visits v on v.id = vs.visitId AND v.churchId = vs.churchId WHERE vs.churchId=${churchId} AND vs.sessionId = ${sessionId} AND v.personId = ${personId}`.execute(getDb());
    return rows.rows;
  }

  // One record per person present in the session (a person can hold duplicate records); records with no person are left out.
  // Someone picked up and checked in again shows the record that is still open.
  public async loadForSession(churchId: string, sessionId: string) {
    const rows = await sql<VisitSessionRow>`SELECT vs.*, v.personId, v.checkinType, v.checkinTime, v.checkoutTime, v.checkedOutBy, v.checkedInById FROM visitSessions vs INNER JOIN visits v on v.id = vs.visitId WHERE vs.churchId=${churchId} AND vs.sessionId = ${sessionId} AND v.personId IS NOT NULL ORDER BY v.checkinTime, vs.id`.execute(getDb());
    const open = new Set(rows.rows.filter((row) => !row.checkoutTime).map((row) => row.personId));
    const seen = new Set<string>();
    return rows.rows.filter((row) => (!row.checkoutTime || !open.has(row.personId)) && !seen.has(row.personId) && !!seen.add(row.personId)).map((row) => this.rowToModel(row));
  }

  public convertToModel(_churchId: string, data: VisitSessionRow): VisitSession {
    return this.rowToModel(data);
  }

  public convertAllToModel(_churchId: string, data: VisitSessionRow[]): VisitSession[] {
    return data.map((row) => this.rowToModel(row));
  }

  protected rowToModel(row: VisitSessionRow): VisitSession {
    const result: VisitSession = { id: row.id, visitId: row.visitId, sessionId: row.sessionId };
    if (row.personId !== undefined) {
      result.visit = {
        id: result.visitId,
        personId: row.personId,
        checkinType: row.checkinType,
        checkinTime: row.checkinTime,
        checkoutTime: row.checkoutTime,
        checkedOutBy: row.checkedOutBy,
        checkedInById: row.checkedInById
      };
    }
    return result;
  }
}
