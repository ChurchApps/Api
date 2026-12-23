import { injectable } from "inversify";
import { sql } from "kysely";
import { getDb } from "../db/index.js";
import { UniqueIdHelper } from "@churchapps/apihelper";
import { ChurchDateHelper } from "../../../shared/helpers/ChurchDateHelper.js";
import { DateHelper } from "../../../shared/helpers/DateHelper.js";
import { DonationBatch } from "../models/index.js";

// A refunded or failed gift stays listed in its batch but is not money the church has.
const RECEIVED = sql`SUM(CASE WHEN status IN ('refunded', 'failed') THEN 0 ELSE amount END)`;

@injectable()
export class DonationBatchRepo {

  public async save(model: DonationBatch) {
    return model.id ? this.update(model) : this.create(model);
  }

  private async create(batch: DonationBatch): Promise<DonationBatch> {
    batch.id = UniqueIdHelper.shortId();
    const batchDate = DateHelper.toMysqlDateOnly(batch.batchDate);
    await getDb().insertInto("donationBatches").values({
      id: batch.id,
      churchId: batch.churchId,
      name: batch.name,
      batchDate,
      status: "open"
    }).execute();
    batch.status = "open";
    return batch;
  }

  private async update(batch: DonationBatch): Promise<DonationBatch> {
    const batchDate = DateHelper.toMysqlDateOnly(batch.batchDate);
    await getDb().updateTable("donationBatches").set({
      name: batch.name,
      batchDate
    }).where("id", "=", batch.id).where("churchId", "=", batch.churchId).execute();
    return batch;
  }

  // Status only changes here, never through save, so posting a batch cannot reopen it.
  public async setStatus(churchId: string, id: string, status: "open" | "closed", userId?: string) {
    const closed = status === "closed";
    await getDb().updateTable("donationBatches").set({
      status,
      closedDate: closed ? new Date() : null,
      closedBy: closed ? userId || null : null
    }).where("id", "=", id).where("churchId", "=", churchId).execute();
  }

  public async delete(churchId: string, id: string) {
    await getDb().deleteFrom("donationBatches").where("id", "=", id).where("churchId", "=", churchId).execute();
  }

  public async load(churchId: string, id: string) {
    return (await getDb().selectFrom("donationBatches").selectAll().where("id", "=", id).where("churchId", "=", churchId).executeTakeFirst()) ?? null;
  }

  // Online and API-logged gifts go to the online batch, never into a staff-entered batch like "Sunday cash".
  // batchDate is only used when the batch has to be created: the first gift's calendar day.
  public async getOrCreateCurrent(churchId: string, batchDate?: Date | string) {
    const data = (await getDb().selectFrom("donationBatches").selectAll()
      .where("churchId", "=", churchId)
      .where("name", "=", "Online Donation")
      .orderBy("batchDate", "desc")
      .limit(1)
      .executeTakeFirst()) ?? null;
    if (data) return this.convertToModel(churchId, data);
    else {
      const batch: DonationBatch = { churchId, name: "Online Donation", batchDate: batchDate ?? (await ChurchDateHelper.toChurchDate(churchId, new Date())) };
      await this.save(batch);
      return batch;
    }
  }

  // startDate ("2026-01-01") leaves out batches dated before it, and any batch without a date.
  public async loadAll(churchId: string, startDate?: string) {
    const result = await sql<DonationBatch>`
      SELECT db.*,
        IFNULL(d.donationCount, 0) AS donationCount,
        IFNULL(d.totalAmount, 0) AS totalAmount
      FROM donationBatches db
      LEFT JOIN (
        SELECT batchId, COUNT(*) AS donationCount, ${RECEIVED} AS totalAmount
        FROM donations
        WHERE churchId = ${churchId} ${DonationBatchRepo.inBatchesSince(churchId, startDate)}
        GROUP BY batchId
      ) d ON db.id = d.batchId
      WHERE db.churchId = ${churchId} ${startDate ? sql`AND db.batchDate >= ${startDate}` : sql``}
      ORDER BY db.batchDate DESC`.execute(getDb());
    return this.convertAllToModel(churchId, result.rows);
  }

  // One row per batch + gift currency, so batch totals can be converted without reading every donation.
  // A null currency is left as-is; the caller treats it as the church currency.
  public async loadAmountsByCurrency(churchId: string, batchId?: string, startDate?: string) {
    const batchFilter = batchId ? sql`AND batchId = ${batchId}` : DonationBatchRepo.inBatchesSince(churchId, startDate);
    const amounts = await sql<{ batchId: string; currency: string | null; donationCount: number | string; amount: number | string }>`
      SELECT batchId, currency, COUNT(*) AS donationCount, ${RECEIVED} AS amount
      FROM donations
      WHERE churchId = ${churchId}
        ${batchFilter}
      GROUP BY batchId, currency`.execute(getDb());

    const amountsByBatch = new Map<string, { currency: string | null; amount: number; donationCount: number }[]>();
    for (const row of amounts.rows) {
      const list = amountsByBatch.get(row.batchId) ?? [];
      list.push({ currency: row.currency, amount: Number(row.amount), donationCount: Number(row.donationCount) });
      amountsByBatch.set(row.batchId, list);
    }
    return amountsByBatch;
  }

  private static inBatchesSince(churchId: string, startDate?: string) {
    return startDate ? sql`AND batchId IN (SELECT id FROM donationBatches WHERE churchId = ${churchId} AND batchDate >= ${startDate})` : sql``;
  }

  private rowToModel(data: DonationBatch): DonationBatch {
    return {
      id: data.id,
      name: data.name,
      batchDate: data.batchDate,
      status: data.status || "open",
      closedDate: data.closedDate,
      closedBy: data.closedBy,
      donationCount: data.donationCount,
      totalAmount: data.totalAmount
    };
  }

  public convertToModel(_churchId: string, data: DonationBatch) {
    return this.rowToModel(data);
  }

  public convertAllToModel(_churchId: string, data: DonationBatch[]) {
    return data.map((d) => this.rowToModel(d));
  }
}
