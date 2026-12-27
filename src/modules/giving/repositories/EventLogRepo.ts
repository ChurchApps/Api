import { injectable } from "inversify";
import { sql } from "kysely";
import { getDb } from "../db/index.js";
import { UniqueIdHelper } from "@churchapps/apihelper";
import { EventLog } from "../models/index.js";
import type { MobilePaymentIntent } from "../../../shared/helpers/gateways/IGatewayProvider.js";

import { isDuplicateKeyError } from "../../../shared/helpers/isDuplicateKeyError.js";

export { isDuplicateKeyError } from "../../../shared/helpers/isDuplicateKeyError.js";

// The provider column of mobile payment rows; GdprErasureHelper finds them by it.
const MOBILE_PAYMENT = "mobileMoney";

@injectable()
export class EventLogRepo {

  public async save(eventLog: EventLog) {
    if (eventLog.providerId) {
      const existingEvent = await this.loadByProviderId(eventLog.churchId as string, eventLog.providerId);
      if (existingEvent) {
        return this.update({ ...eventLog, id: existingEvent.id });
      }
    }
    // B1Admin's resolve toggle posts { id, resolved } with no providerId.
    if (eventLog.id) return this.update(eventLog);
    return this.create(eventLog);
  }

  // One donor's press of Give. The unique providerId lets one request start it; a repeat is told what came of it.
  public async startAttempt(churchId: string, key: string): Promise<boolean> {
    try {
      await this.create({ id: "", churchId, provider: "donate", providerId: `attempt:${key}`, eventType: "attempt", status: "started", created: new Date() });
      return true;
    } catch (e) {
      if (isDuplicateKeyError(e)) return false;
      throw e;
    }
  }

  public async loadAttemptResult(churchId: string, key: string): Promise<{ id?: string; status?: string } | null> {
    const attempt = await this.loadByProviderId(churchId, `attempt:${key}`);
    return attempt?.status === "finished" ? JSON.parse(attempt.message || "{}") : null;
  }

  // True for the one request that finishes it.
  public async finishAttempt(churchId: string, key: string, result: { id?: string; status?: string }): Promise<boolean> {
    const updated = await getDb().updateTable("eventLogs").set({ status: "finished", message: JSON.stringify(result) })
      .where("churchId", "=", churchId).where("providerId", "=", `attempt:${key}`).where("status", "=", "started").executeTakeFirst();
    return Number(updated?.numUpdatedRows ?? 0) > 0;
  }

  // Nothing was charged, so the same press may be tried again.
  public async clearAttempt(churchId: string, key: string): Promise<void> {
    await getDb().deleteFrom("eventLogs").where("churchId", "=", churchId).where("providerId", "=", `attempt:${key}`).where("status", "=", "started").execute();
  }

  // What a mobile money payment is for, kept from before the donor's phone is asked until the gateway reports it.
  // False when this payment was already started.
  public async startMobilePayment(churchId: string, id: string, intent: MobilePaymentIntent): Promise<boolean> {
    try {
      await this.create({ id: "", churchId, provider: MOBILE_PAYMENT, providerId: `mobile:${id}`, eventType: "mobile payment", status: "started", message: JSON.stringify(intent), created: new Date() });
      return true;
    } catch (e) {
      if (isDuplicateKeyError(e)) return false;
      throw e;
    }
  }

  public async loadMobilePayment(churchId: string, id: string): Promise<MobilePaymentIntent | null> {
    const row = await this.loadByProviderId(churchId, `mobile:${id}`);
    return row ? { ...JSON.parse(row.message || "{}"), finished: row.status === "finished" } : null;
  }

  // True for the one request that finishes it.
  public async finishMobilePayment(churchId: string, id: string): Promise<boolean> {
    const updated = await getDb().updateTable("eventLogs").set({ status: "finished" })
      .where("churchId", "=", churchId).where("providerId", "=", `mobile:${id}`).where("status", "=", "started").executeTakeFirst();
    return Number(updated?.numUpdatedRows ?? 0) > 0;
  }

  // The gateway refused it, so no money can move under this id.
  public async clearMobilePayment(churchId: string, id: string): Promise<void> {
    await getDb().deleteFrom("eventLogs").where("churchId", "=", churchId).where("providerId", "=", `mobile:${id}`).where("status", "=", "started").execute();
  }

  // A duplicate providerId throws (ER_DUP_ENTRY): the caller that loses the race must not process the event again.
  private async create(model: EventLog): Promise<EventLog> {
    if (!model.id) model.id = UniqueIdHelper.shortId();
    await getDb().insertInto("eventLogs").values({
      id: model.id,
      churchId: model.churchId,
      customerId: model.customerId,
      provider: model.provider,
      providerId: model.providerId,
      eventType: model.eventType,
      message: model.message,
      status: model.status,
      created: model.created,
      resolved: false
    }).execute();
    return model;
  }

  private async update(model: EventLog): Promise<EventLog> {
    // The resolved flag is all that changes; a re-imported event carries none.
    if (model.resolved === undefined) return model;
    await getDb().updateTable("eventLogs").set({ resolved: model.resolved }).where("id", "=", model.id).where("churchId", "=", model.churchId).execute();
    return model;
  }

  public async delete(churchId: string, id: string) {
    await getDb().deleteFrom("eventLogs").where("id", "=", id).where("churchId", "=", churchId).execute();
  }

  public async load(churchId: string, id: string) {
    return (await getDb().selectFrom("eventLogs").selectAll().where("id", "=", id).where("churchId", "=", churchId).executeTakeFirst()) ?? null;
  }

  public async loadByProviderId(churchId: string, providerId: string): Promise<EventLog | null> {
    const row = (await getDb().selectFrom("eventLogs").selectAll()
      .where("churchId", "=", churchId)
      .where("providerId", "=", providerId)
      .limit(1)
      .executeTakeFirst()) ?? null;
    return row ? this.rowToModel(row) : null;
  }

  public async loadByType(churchId: string, status: string): Promise<EventLog[]> {
    const result = await sql<EventLog>`
      SELECT eventLogs.*, customers.personId
      FROM eventLogs
      LEFT JOIN customers ON customers.id = eventLogs.customerId AND customers.churchId = eventLogs.churchId
      WHERE eventLogs.status = ${status}
        AND eventLogs.churchId = ${churchId}
      ORDER BY eventLogs.created DESC`.execute(getDb());
    return result.rows;
  }

  public async loadAll(churchId: string): Promise<EventLog[]> {
    return getDb().selectFrom("eventLogs").selectAll().where("churchId", "=", churchId).orderBy("created", "desc").execute();
  }

  public convertToModel(_churchId: string, data: EventLog) {
    return data ? this.rowToModel(data) : null;
  }

  public convertAllToModel(_churchId: string, data: EventLog[]) {
    return data.map((d) => this.rowToModel(d));
  }

  private rowToModel(row: EventLog): EventLog {
    return { ...row };
  }
}
