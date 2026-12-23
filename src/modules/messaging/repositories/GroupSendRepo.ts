import { injectable } from "inversify";
import { sql } from "kysely";
import { isDuplicateKeyError } from "../../../shared/helpers/isDuplicateKeyError.js";
import { getDb } from "../db/index.js";
import { ScheduledNotification } from "../models/index.js";
import { mysqlDate } from "./MysqlDate.js";

const LEASE_MINUTES = 10; // longer than any run, so an older claim belongs to a worker that died

const nowSql = () => mysqlDate(new Date());
const leaseCutoff = () => mysqlDate(new Date(Date.now() - LEASE_MINUTES * 60 * 1000));

// A group email or text on its way out. The jobs share the scheduledNotifications table, and the one-minute timer
// that reads it, but use their own statuses so the push code never picks them up:
// preparing (recipients being saved) > queued > sending > queued ... > done.
@injectable()
export class GroupSendRepo {
  // False when this id was already used: the same press of Send arrived again.
  public async create(job: ScheduledNotification): Promise<boolean> {
    try {
      await getDb().insertInto("scheduledNotifications").values({
        id: job.id,
        churchId: job.churchId,
        audience: job.audience,
        groupId: job.groupId || null,
        title: job.title,
        message: job.message,
        sendAt: nowSql(),
        status: "preparing",
        claimedAt: nowSql(),
        attemptCount: 0,
        createdByPersonId: job.createdByPersonId || null,
        dateCreated: nowSql()
      }).execute();
      return true;
    } catch (e) {
      if (isDuplicateKeyError(e)) return false;
      throw e;
    }
  }

  public async load(churchId: string, id: string): Promise<ScheduledNotification | undefined> {
    return getDb().selectFrom("scheduledNotifications").selectAll()
      .where("churchId", "=", churchId).where("id", "=", id).where("audience", "in", ["email", "text"]).executeTakeFirst();
  }

  public async queue(churchId: string, id: string) {
    await getDb().updateTable("scheduledNotifications").set({ status: "queued" })
      .where("churchId", "=", churchId).where("id", "=", id).where("status", "=", "preparing").execute();
  }

  // Queued jobs, plus any whose worker died part-way.
  public async loadDue(): Promise<ScheduledNotification[]> {
    return getDb().selectFrom("scheduledNotifications").selectAll()
      .where((eb) => eb.or([
        eb("status", "=", "queued"),
        eb.and([eb("status", "in", ["preparing", "sending"]), eb("claimedAt", "<", leaseCutoff())])
      ]))
      .orderBy("sendAt")
      .execute();
  }

  // Atomic: one worker at a time moves a job to sending.
  public async claim(churchId: string, id: string): Promise<boolean> {
    const result = await getDb().updateTable("scheduledNotifications")
      .set({ status: "sending", claimedAt: nowSql(), attemptCount: sql`attemptCount + 1` })
      .where("churchId", "=", churchId).where("id", "=", id)
      .where((eb) => eb.or([
        eb("status", "=", "queued"),
        eb.and([eb("status", "in", ["preparing", "sending"]), eb("claimedAt", "<", leaseCutoff())])
      ]))
      .executeTakeFirst();
    return Number(result?.numUpdatedRows ?? 0) > 0;
  }

  // Hands the rest to the next timer run.
  public async release(churchId: string, id: string) {
    await getDb().updateTable("scheduledNotifications").set({ status: "queued" })
      .where("churchId", "=", churchId).where("id", "=", id).where("status", "=", "sending").execute();
  }

  public async saveMessage(churchId: string, id: string, message: string) {
    await getDb().updateTable("scheduledNotifications").set({ message })
      .where("churchId", "=", churchId).where("id", "=", id).execute();
  }

  public async finish(churchId: string, id: string, message: string, recipientCount: number, successCount: number) {
    await getDb().updateTable("scheduledNotifications").set({ status: "done", sentAt: nowSql(), message, recipientCount, successCount })
      .where("churchId", "=", churchId).where("id", "=", id).execute();
  }

  public async delete(churchId: string, id: string) {
    await getDb().deleteFrom("scheduledNotifications").where("churchId", "=", churchId).where("id", "=", id).where("status", "in", ["preparing", "done"]).execute();
  }
}
