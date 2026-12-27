import { readAcrossChurches } from "../../../shared/infrastructure/demo/ChurchStore.js";
import { sql } from "kysely";
import { injectable } from "inversify";
import { UniqueIdHelper } from "@churchapps/apihelper";
import { getDb } from "../db/index.js";
import { DeliveryLog } from "../models/index.js";
import { DateHelper } from "../../../shared/helpers/DateHelper.js";
import { mysqlDate } from "./MysqlDate.js";

// Mail whose wording the church writes. Role and group invites are a fixed template and are not counted.
const CHURCH_AUTHORED = ["email", "formFollowUp", "workflowEmail"];

const SENDING = "sending:";

@injectable()
export class DeliveryLogRepo {
  public async save(model: DeliveryLog) {
    return model.id ? this.update(model) : this.create(model);
  }

  private async create(model: DeliveryLog): Promise<DeliveryLog> {
    model.id = UniqueIdHelper.shortId();
    await getDb().insertInto("deliveryLogs").values({
      id: model.id,
      churchId: model.churchId,
      personId: model.personId,
      contentType: model.contentType,
      contentId: model.contentId,
      deliveryMethod: model.deliveryMethod,
      success: model.success,
      errorMessage: model.errorMessage,
      deliveryAddress: model.deliveryAddress,
      attemptTime: sql`NOW()`
    }).execute();
    return model;
  }

  private async update(model: DeliveryLog): Promise<DeliveryLog> {
    await getDb().updateTable("deliveryLogs").set({
      success: model.success,
      errorMessage: model.errorMessage
    }).where("id", "=", model.id).where("churchId", "=", model.churchId).execute();
    return model;
  }

  public async createMany(models: DeliveryLog[]): Promise<DeliveryLog[]> {
    if (models.length === 0) return models;
    models.forEach((m) => { m.id = UniqueIdHelper.shortId(); });
    await getDb().insertInto("deliveryLogs").values(models.map((m) => ({
      id: m.id,
      churchId: m.churchId,
      personId: m.personId,
      contentType: m.contentType,
      contentId: m.contentId,
      deliveryMethod: m.deliveryMethod,
      success: m.success,
      errorMessage: m.errorMessage ?? null,
      deliveryAddress: m.deliveryAddress,
      attemptTime: sql`NOW()`
    }))).execute();
    return models;
  }

  // Reserved rows are inserted before the send; stamping the real attempt time keeps SES feedback matching accurate.
  public async markAttempt(churchId: string, id: string, success: boolean, errorMessage?: string) {
    await getDb().updateTable("deliveryLogs").set({ success, errorMessage: errorMessage?.slice(0, 500), attemptTime: sql`NOW()` })
      .where("id", "=", id).where("churchId", "=", churchId).execute();
  }

  // Finds the row of an accepted WhatsApp message by the id kept in errorMessage and marks it failed.
  public async failByMessageId(churchId: string, messageId: string, errorMessage: string): Promise<DeliveryLog | null> {
    const row = await getDb().selectFrom("deliveryLogs").selectAll()
      .where("churchId", "=", churchId).where("errorMessage", "=", messageId).where("success", "=", true)
      .limit(1).executeTakeFirst();
    if (!row) return null;
    await getDb().updateTable("deliveryLogs").set({ success: false, errorMessage: errorMessage.slice(0, 500) })
      .where("id", "=", row.id).where("churchId", "=", churchId).execute();
    return row;
  }

  // Takes the next few waiting recipients of a group send. The mark goes on before anything is sent, so a person
  // whose attempt was cut off is never picked up a second time.
  public async claimWaiting(churchId: string, contentType: string, contentId: string, limit: number): Promise<DeliveryLog[]> {
    const mark = SENDING + UniqueIdHelper.shortId();
    const waiting = await getDb().selectFrom("deliveryLogs").select("id")
      .where("churchId", "=", churchId).where("contentType", "=", contentType).where("contentId", "=", contentId)
      .where("success", "is", null).where("errorMessage", "is", null)
      .orderBy("id").limit(limit).execute();
    if (!waiting.length) return [];
    const ids = waiting.map((r) => r.id);
    await getDb().updateTable("deliveryLogs").set({ errorMessage: mark, attemptTime: sql`NOW()` })
      .where("churchId", "=", churchId).where("id", "in", ids)
      .where("success", "is", null).where("errorMessage", "is", null).execute();
    return getDb().selectFrom("deliveryLogs").selectAll()
      .where("churchId", "=", churchId).where("id", "in", ids).where("errorMessage", "=", mark).orderBy("id").execute();
  }

  // Closes recipients a dead worker had started on: they may have been reached, so they are not tried again.
  public async failInterrupted(churchId: string, contentType: string, contentId: string, errorMessage: string) {
    await getDb().updateTable("deliveryLogs").set({ success: false, errorMessage })
      .where("churchId", "=", churchId).where("contentType", "=", contentType).where("contentId", "=", contentId)
      .where("success", "is", null).where("errorMessage", "like", SENDING + "%").execute();
  }

  public async failWaiting(churchId: string, contentType: string, contentId: string, errorMessage: string) {
    await getDb().updateTable("deliveryLogs").set({ success: false, errorMessage })
      .where("churchId", "=", churchId).where("contentType", "=", contentType).where("contentId", "=", contentId)
      .where("success", "is", null).where("errorMessage", "is", null).execute();
  }

  public async deleteByContent(churchId: string, contentType: string, contentId: string) {
    await getDb().deleteFrom("deliveryLogs")
      .where("churchId", "=", churchId).where("contentType", "=", contentType).where("contentId", "=", contentId).execute();
  }

  public async countOutcomes(churchId: string, contentType: string, contentId: string, optedOutMessage: string) {
    const row = await getDb().selectFrom("deliveryLogs").select([
      sql<number>`SUM(CASE WHEN success=1 THEN 1 ELSE 0 END)`.as("sent"),
      sql<number>`SUM(CASE WHEN success IS NULL THEN 1 ELSE 0 END)`.as("waiting"),
      sql<number>`SUM(CASE WHEN success=0 AND errorMessage=${optedOutMessage} THEN 1 ELSE 0 END)`.as("optedOut"),
      sql<number>`COUNT(*)`.as("total")
    ]).where("churchId", "=", churchId).where("contentType", "=", contentType).where("contentId", "=", contentId).executeTakeFirst();
    const [sent, waiting, optedOut, total] = [row?.sent, row?.waiting, row?.optedOut, row?.total].map((n) => Number(n ?? 0));
    return { sent, waiting, optedOut, failed: total - sent - waiting - optedOut };
  }

  public async deleteIds(churchId: string, ids: string[]) {
    if (ids.length === 0) return;
    await getDb().deleteFrom("deliveryLogs").where("churchId", "=", churchId).where("id", "in", ids).execute();
  }

  public async loadById(churchId: string, id: string) {
    return (await getDb().selectFrom("deliveryLogs").selectAll()
      .where("id", "=", id).where("churchId", "=", churchId).executeTakeFirst()) ?? null;
  }

  public async loadByContent(churchId: string, contentType: string, contentId: string) {
    return getDb().selectFrom("deliveryLogs").selectAll()
      .where("churchId", "=", churchId)
      .where("contentType", "=", contentType)
      .where("contentId", "=", contentId)
      .orderBy("attemptTime", "desc")
      .execute();
  }

  public async loadByPerson(churchId: string, personId: string, startDate?: Date, endDate?: Date) {
    let query = getDb().selectFrom("deliveryLogs").selectAll()
      .where("churchId", "=", churchId)
      .where("personId", "=", personId);
    if (startDate) {
      query = query.where("attemptTime", ">=", mysqlDate(startDate));
    }
    if (endDate) {
      query = query.where("attemptTime", "<=", mysqlDate(endDate));
    }
    return query.orderBy("attemptTime", "desc").execute();
  }

  // Rows carry the personId they were sent to, so failures match by person, not by the address on file today.
  public async loadFailuresByPerson(churchId: string, personId: string, limit: number) {
    return getDb().selectFrom("deliveryLogs")
      .select(["attemptTime", "deliveryMethod", "deliveryAddress", "errorMessage"])
      .where("churchId", "=", churchId)
      .where("personId", "=", personId)
      .where("success", "=", false)
      .orderBy("attemptTime", "desc")
      .limit(limit)
      .execute();
  }

  public async loadLatestEmailEvent(churchId: string, personId: string) {
    return (await getDb().selectFrom("deliveryLogs").selectAll()
      .where("churchId", "=", churchId)
      .where("personId", "=", personId)
      .where("deliveryMethod", "in", ["email", "sesBounce"])
      .orderBy("attemptTime", "desc")
      .limit(1)
      .executeTakeFirst()) ?? null;
  }

  public async loadRecent(churchId: string, limit: number = 100) {
    return getDb().selectFrom("deliveryLogs").selectAll()
      .where("churchId", "=", churchId)
      .orderBy("attemptTime", "desc")
      .limit(limit)
      .execute();
  }

  public async countChurchEmailsSince(churchId: string, since: Date): Promise<number> {
    const row = await getDb().selectFrom("deliveryLogs")
      .select((eb) => eb.fn.countAll<number>().as("cnt"))
      .where("churchId", "=", churchId)
      .where("deliveryMethod", "=", "email")
      .where("contentType", "in", CHURCH_AUTHORED)
      .where("attemptTime", ">=", mysqlDate(since))
      .executeTakeFirst();
    return Number(row?.cnt ?? 0);
  }

  // Days whose bounces/complaints exceed 2% of sends don't count, so a dirty list can't grow the allowance.
  public async bestChurchEmailDay(churchId: string, from: Date, to: Date): Promise<number> {
    const result = await sql<{ best: number }>`SELECT MAX(sent) AS best FROM (SELECT SUM(deliveryMethod='email' AND success=1) AS sent, SUM(deliveryMethod IN ('sesBounce','sesComplaint')) AS feedback FROM deliveryLogs WHERE churchId=${churchId} AND contentType IN (${sql.join(CHURCH_AUTHORED)}) AND deliveryMethod IN ('email','sesBounce','sesComplaint') AND attemptTime >= ${DateHelper.toMysqlDate(from)} AND attemptTime < ${DateHelper.toMysqlDate(to)} GROUP BY DATE(attemptTime) HAVING feedback <= sent * 0.02) d`.execute(getDb());
    return Number(result.rows[0]?.best ?? 0);
  }

  public async countByMethodSince(churchId: string, deliveryMethod: string, since: Date): Promise<number> {
    const row = await getDb().selectFrom("deliveryLogs")
      .select((eb) => eb.fn.countAll<number>().as("cnt"))
      .where("churchId", "=", churchId)
      .where("deliveryMethod", "=", deliveryMethod)
      .where("attemptTime", ">=", mysqlDate(since))
      .executeTakeFirst();
    return Number(row?.cnt ?? 0);
  }

  public async findChurchEmailByAddress(address: string, from: Date, to: Date) {
    const logs = await readAcrossChurches(() => getDb().selectFrom("deliveryLogs").selectAll()
      .where("deliveryAddress", "=", address)
      .where("deliveryMethod", "=", "email")
      .where("contentType", "in", CHURCH_AUTHORED)
      .where("attemptTime", ">=", mysqlDate(from))
      .where("attemptTime", "<=", mysqlDate(to))
      .orderBy("attemptTime", "desc")
      .executeTakeFirst(), false, "feedback");
    return logs.filter(Boolean).sort((a, b) => new Date(b.attemptTime).getTime() - new Date(a.attemptTime).getTime())[0] ?? null;
  }

  public async delete(churchId: string, id: string) {
    await getDb().deleteFrom("deliveryLogs").where("id", "=", id).where("churchId", "=", churchId).execute();
  }

  protected rowToModel(data: DeliveryLog): DeliveryLog {
    return {
      id: data.id,
      churchId: data.churchId,
      personId: data.personId,
      contentType: data.contentType,
      contentId: data.contentId,
      deliveryMethod: data.deliveryMethod,
      success: data.success,
      errorMessage: data.errorMessage,
      deliveryAddress: data.deliveryAddress,
      attemptTime: data.attemptTime
    };
  }

  public convertToModel(data: DeliveryLog) {
    return this.rowToModel(data);
  }

  public convertAllToModel(data: DeliveryLog[]) {
    return data.map((d) => this.rowToModel(d));
  }
}
