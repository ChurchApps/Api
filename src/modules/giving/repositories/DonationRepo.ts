import { demoStore } from "../../../shared/infrastructure/demo/ChurchStore.js";
import { injectable } from "inversify";
import { sql } from "kysely";
import { getDb } from "../db/index.js";
import { UniqueIdHelper, DateHelper, ArrayHelper } from "@churchapps/apihelper";
import { DateHelper as LocalDateHelper } from "../../../shared/helpers/DateHelper.js";
import { CalendarDateSql } from "../../../shared/helpers/CalendarDateSql.js";
import { Donation, FundDonation } from "../models/index.js";
import type { DonationStatus } from "../models/Donation.js";
import { FundDonationRepo } from "./FundDonationRepo.js";
import { FundRepo } from "./FundRepo.js";
import { AwaitedGifts } from "./AwaitedGifts.js";
import { withChurchTransaction } from "../../../shared/infrastructure/ChurchTransaction.js";
import { isDuplicateKeyError } from "../../../shared/helpers/isDuplicateKeyError.js";
import { deterministicId } from "../../../shared/helpers/DeterministicId.js";
import type { DonationPersonFundRow, DonationRow, DonationWeekRow, WeeklyDonationSummary } from "./types.js";
import { WebhookDispatcher } from "../../../shared/webhooks/index.js";
import { DONATION_READY, InternalEventBus } from "../../../shared/events/InternalEventBus.js";

@injectable()
export class DonationRepo {

  // A Donation trigger acts on a paid gift from a known donor.
  private static canTrigger(donation: { personId?: string | null; status?: string | null }): boolean {
    return !!donation.personId && (!donation.status || donation.status === "complete");
  }

  public async save(donation: Donation, fundDonations?: FundDonation[]) {
    if (donation.personId === "") donation.personId = null;
    // Emit here rather than in the controller — online giving is logged through
    // GatewayService, so the repo is the only chokepoint that catches every path.
    const isNew = !donation.id;
    // The gift as it was before an edit, to tell when it first gets a donor.
    const before = isNew ? null : await this.load(donation.churchId, donation.id);
    const saved = await (isNew ? this.create(donation) : this.update(donation));
    // Fund rows are written before the emit so trigger conditions and gift merge fields see them.
    if (fundDonations?.length) {
      const fundDonationRepo = new FundDonationRepo();
      for (const fd of fundDonations) {
        fd.churchId = saved.churchId;
        fd.donationId = saved.id;
        await fundDonationRepo.save(fd);
      }
    }
    await WebhookDispatcher.emit(saved.churchId, isNew ? "donation.created" : "donation.updated", saved);
    // Staff can also settle or refund a gift by editing its status.
    if (before && saved.status === "complete" && (before.status === "pending" || before.status === "failed")) await WebhookDispatcher.emit(saved.churchId, "donation.completed", saved);
    if (before && saved.status === "refunded" && before.status !== "refunded") await this.announceRefund(saved.churchId, saved.id, Number(before.amount));
    // A gift entered as Anonymous started no Donation trigger; giving it a donor is the first chance to.
    if (before && !DonationRepo.canTrigger(before)) {
      const after = await this.load(saved.churchId, saved.id);
      if (after && DonationRepo.canTrigger(after)) await InternalEventBus.publish(saved.churchId, DONATION_READY, after);
    }
    return saved;
  }

  // Records a gateway gift once per transaction, however many deliveries, retries and charge calls report it.
  // Ids come from the transaction, so the primary keys settle a race, and a call that died between the
  // donation and its fund rows is finished by the next one. Whoever completes the gift announces it.
  public async saveOnce(donation: Donation, fundDonations: FundDonation[] = []): Promise<Donation> {
    const { churchId, transactionId } = donation;
    if (!transactionId) return this.save(donation, fundDonations);
    if (donation.personId === "") donation.personId = null;

    let saved = await this.loadByTransactionId(churchId, transactionId);
    let inserted = false;
    if (!saved) {
      donation.id = deterministicId(churchId, "donation", transactionId);
      try {
        saved = await this.create(donation);
        inserted = true;
      } catch (e) {
        if (!isDuplicateKeyError(e)) throw e;
        const row = await this.load(churchId, donation.id);
        if (!row) throw e;
        saved = this.rowToModel(row);
      }
    }

    let completed = inserted && fundDonations.length === 0;
    const fundDonationRepo = new FundDonationRepo();
    if (fundDonations.length > 0 && (inserted || (await fundDonationRepo.loadByDonationId(churchId, saved.id)).length === 0)) {
      fundDonations.forEach((fd, i) => Object.assign(fd, { id: deterministicId(churchId, "fundDonation", saved.id, i), churchId, donationId: saved.id }));
      try {
        await fundDonationRepo.createAll(fundDonations);
        completed = true;
      } catch (e) {
        if (!isDuplicateKeyError(e)) throw e;
      }
    }

    if (completed) await WebhookDispatcher.emit(churchId, "donation.created", saved);
    const status = donation.status || "complete";
    // The other report of this payment stored it as pending while this one already knows the outcome.
    if (!inserted && saved.transactionId === transactionId && saved.status === "pending" && status !== "pending") {
      await this.updateStatus(churchId, transactionId, status);
      saved.status = status;
    }
    return saved;
  }

  private async create(donation: Donation): Promise<Donation> {
    if (!donation.id) donation.id = UniqueIdHelper.shortId();
    donation.entryTime = new Date();
    if (!donation.status) donation.status = "complete";
    const donationDate = LocalDateHelper.toMysqlDateOnly(donation.donationDate);
    const entryTime = DateHelper.toMysqlDate(donation.entryTime);
    await getDb().insertInto("donations").values({
      id: donation.id,
      churchId: donation.churchId,
      batchId: donation.batchId,
      personId: donation.personId,
      donationDate,
      amount: donation.amount,
      currency: donation.currency,
      method: donation.method,
      methodDetails: donation.methodDetails,
      notes: donation.notes,
      memo: donation.memo,
      entryTime,
      enteredBy: donation.enteredBy ?? null,
      status: donation.status,
      transactionId: donation.transactionId
    }).execute();
    if (donation.transactionId) await AwaitedGifts.clear(donation.churchId, donation.transactionId);
    return donation;
  }

  private async update(donation: Donation): Promise<Donation> {
    const donationDate = LocalDateHelper.toMysqlDateOnly(donation.donationDate);
    const entryTime = DateHelper.toMysqlDate(donation.entryTime as Date);
    await getDb().updateTable("donations").set({
      batchId: donation.batchId,
      personId: donation.personId,
      donationDate,
      amount: donation.amount,
      currency: donation.currency,
      method: donation.method,
      methodDetails: donation.methodDetails,
      notes: donation.notes,
      memo: donation.memo,
      entryTime,
      status: donation.status,
      transactionId: donation.transactionId
    }).where("id", "=", donation.id).where("churchId", "=", donation.churchId).execute();
    return donation;
  }

  public async delete(churchId: string, id: string) {
    await getDb().deleteFrom("fundDonations").where("churchId", "=", churchId).where("donationId", "=", id).execute();
    await getDb().deleteFrom("donations").where("id", "=", id).where("churchId", "=", churchId).execute();
  }

  public async load(churchId: string, id: string) {
    return (await getDb().selectFrom("donations").selectAll().where("id", "=", id).where("churchId", "=", churchId).executeTakeFirst()) ?? null;
  }

  public async loadAll(churchId: string) {
    const rows = await getDb().selectFrom("donations").selectAll()
      .where("churchId", "=", churchId)
      .where((eb) => eb.or([eb("status", "is", null), eb("status", "=", "complete")]))
      .orderBy("donationDate", "desc")
      .execute();
    return rows;
  }

  // Dates are calendar days ("2026-01-01"), inclusive at both ends.
  public async loadByDateRange(churchId: string, startDate: string, endDate: string) {
    const rows = await getDb().selectFrom("donations").selectAll()
      .where("churchId", "=", churchId)
      .where((eb) => eb.or([eb("status", "is", null), eb("status", "=", "complete")]))
      .where(CalendarDateSql.between("donationDate", startDate, endDate))
      .orderBy("donationDate", "desc")
      .execute();
    return rows;
  }

  public async deleteByBatchId(churchId: string, batchId: string) {
    await getDb().deleteFrom("fundDonations").where("churchId", "=", churchId)
      .where("donationId", "in", getDb().selectFrom("donations").select("id").where("churchId", "=", churchId).where("batchId", "=", batchId))
      .execute();
    await getDb().deleteFrom("donations").where("churchId", "=", churchId).where("batchId", "=", batchId).execute();
  }

  public async loadByBatchId(churchId: string, batchId: string) {
    const rows = await getDb().selectFrom("donations").selectAll()
      .where("churchId", "=", churchId)
      .where("batchId", "=", batchId)
      .orderBy("entryTime", "desc")
      .execute();
    return rows;
  }

  public async loadByMethodDetails(churchId: string, method: string, methodDetails: string) {
    return (await getDb().selectFrom("donations").selectAll()
      .where("churchId", "=", churchId)
      .where("method", "=", method)
      .where("methodDetails", "=", methodDetails)
      .orderBy("donationDate", "desc")
      .executeTakeFirst()) ?? null;
  }

  public async loadByPersonId(churchId: string, personId: string, includeNonDeductible = false, includePending = false) {
    // LEFT JOIN, not INNER: a donation whose fund allocation was never written still
    // belongs in the donor's history. An INNER JOIN silently dropped those rows.
    // Giving statements leave out non-deductible funds; the admin person record asks for every gift.
    const deductible = includeNonDeductible ? sql`` : sql`AND (f.taxDeductible = 1 OR f.taxDeductible IS NULL)`;
    // Pending gifts are not money received yet; only the member's own history asks for them. Failed and refunded never show.
    const pending = includePending ? sql`OR d.status = 'pending'` : sql``;
    const result = await sql<DonationRow>`
      SELECT d.*, f.id as fundId, IFNULL(f.name, 'Unkown') as fundName, fd.amount as fundAmount
      FROM donations d
      LEFT JOIN fundDonations fd on fd.donationId = d.id
      LEFT JOIN funds f on f.id = fd.fundId
      WHERE d.churchId = ${churchId} AND d.personId = ${personId} AND (d.status IS NULL OR d.status = 'complete' ${pending}) ${deductible}
      ORDER BY d.donationDate DESC`.execute(getDb());
    return result.rows;
  }

  // Same rows as loadByPersonId (complete gifts to deductible funds), grouped by currency for one calendar year.
  public async loadPersonYearTotals(churchId: string, personId: string, year: number) {
    const result = await sql<{ currency: string | null; amount: number; donationCount: number }>`
      SELECT d.currency, SUM(IFNULL(fd.amount, d.amount)) as amount, COUNT(DISTINCT d.id) as donationCount
      FROM donations d
      LEFT JOIN fundDonations fd on fd.donationId = d.id
      LEFT JOIN funds f on f.id = fd.fundId
      WHERE d.churchId = ${churchId} AND d.personId = ${personId} AND (d.status IS NULL OR d.status = 'complete')
        AND (f.taxDeductible = 1 OR f.taxDeductible IS NULL) AND YEAR(d.donationDate) = ${year}
      GROUP BY d.currency`.execute(getDb());
    return result.rows;
  }

  public async findMatchingDonation(churchId: string, amount: number, donationDate: Date, personId?: string | null): Promise<Donation | null> {
    let query = getDb().selectFrom("donations").selectAll()
      .where("churchId", "=", churchId)
      .where("amount", "=", amount)
      .where(CalendarDateSql.on("donationDate", donationDate));

    if (personId) {
      query = query.where("personId", "=", personId);
    } else {
      query = query.where("personId", "is", null);
    }

    const row = (await query.limit(1).executeTakeFirst()) ?? null;
    return row ? this.rowToModel(row) : null;
  }

  // Gifts of one amount dated on any of these calendar days, whatever their status. The next day is the open end because
  // a stored date may or may not carry a time.
  public async loadByAmountAndDates(churchId: string, amount: number, dates: string[]): Promise<Donation[]> {
    const days = [...new Set(dates)];
    const rows = await getDb().selectFrom("donations").selectAll()
      .where("churchId", "=", churchId)
      .where("amount", "=", amount)
      .where((eb) => eb.or(days.map((day) => eb.and([
        eb(sql.ref<string>("donationDate"), ">=", day),
        eb(sql.ref<string>("donationDate"), "<", LocalDateHelper.addDays(day, 1).slice(0, 10))
      ]))))
      .execute();
    return rows.map((row) => this.rowToModel(row));
  }

  // Amounts come back one row per gift currency so the controller can convert each group into the
  // church currency before adding them up. Donor and gift counts are currency-agnostic, so they are
  // counted once across all currencies (a donor giving in two currencies is still one donor).
  public async loadDashboardKpis(churchId: string, startDate: Date, endDate: Date, fundId?: string) {
    const inRange = CalendarDateSql.between("d.donationDate", startDate, endDate);
    const fundFilter = fundId ? sql`AND fd.fundId = ${fundId}` : sql``;
    const counts = await sql<{ donorCount: number | string; donationCount: number | string }>`
      SELECT COUNT(DISTINCT d.personId) as donorCount, COUNT(DISTINCT d.id) as donationCount
      FROM donations d
      INNER JOIN fundDonations fd on fd.donationId = d.id
      INNER JOIN funds f on f.id = fd.fundId
      WHERE d.churchId = ${churchId}
        AND (d.status IS NULL OR d.status = 'complete')
        AND ${inRange}
        ${fundFilter}`.execute(getDb());
    const amounts = await sql<{ currency: string | null; totalGiving: number; giftSum: number; giftRows: number }>`
      SELECT d.currency AS currency, SUM(fd.amount) as totalGiving,
        SUM(CASE WHEN fd.amount < 0 THEN 0 ELSE d.amount END) as giftSum, SUM(CASE WHEN fd.amount < 0 THEN 0 ELSE 1 END) as giftRows
      FROM donations d
      INNER JOIN fundDonations fd on fd.donationId = d.id
      INNER JOIN funds f on f.id = fd.fundId
      WHERE d.churchId = ${churchId}
        AND (d.status IS NULL OR d.status = 'complete')
        AND ${inRange}
        ${fundFilter}
      GROUP BY d.currency`.execute(getDb());
    return {
      donorCount: Number(counts.rows[0]?.donorCount || 0),
      donationCount: Number(counts.rows[0]?.donationCount || 0),
      amountsByCurrency: amounts.rows
    };
  }

  public async loadSummary(churchId: string, startDate: Date, endDate: Date) {
    const sqlite = demoStore()?.current()?.sqlite;
    const sunday = sql`date(d.donationDate, '-6 days', 'weekday 0')`;
    const week = sqlite ? sunday : sql`STR_TO_DATE(concat(year(d.donationDate), ' ', week(d.donationDate, 0), ' Sunday'), '%X %V %W')`;
    const group = sqlite ? sunday : sql`year(d.donationDate), week(d.donationDate, 0)`;
    const result = await sql<DonationWeekRow>`
      SELECT ${week} AS week,
        SUM(fd.amount) as totalAmount, f.name as fundName, d.currency AS currency
      FROM donations d
      INNER JOIN fundDonations fd on fd.donationId = d.id
      INNER JOIN funds f on f.id = fd.fundId AND f.taxDeductible = 1
      WHERE d.churchId = ${churchId}
        AND (d.status IS NULL OR d.status = 'complete')
        AND ${CalendarDateSql.between("d.donationDate", startDate, endDate)}
      GROUP BY ${group}, f.name, d.currency
      ORDER BY ${group}, f.name`.execute(getDb());
    return result.rows;
  }

  public async loadPersonBasedSummary(churchId: string, startDate: Date, endDate: Date) {
    const result = await sql<DonationPersonFundRow>`
      SELECT d.personId, d.amount as donationAmount, d.currency AS currency, fd.fundId, fd.amount as fundAmount, f.name as fundName
      FROM donations d
      INNER JOIN fundDonations fd on fd.donationId = d.id
      INNER JOIN funds f on f.id = fd.fundId AND f.taxDeductible = 1
      WHERE d.churchId = ${churchId}
        AND (d.status IS NULL OR d.status = 'complete')
        AND ${CalendarDateSql.between("d.donationDate", startDate, endDate)}`.execute(getDb());
    return result.rows;
  }

  private rowToModel(row: DonationRow): Donation {
    const result: Donation = {
      id: row.id,
      churchId: row.churchId,
      batchId: row.batchId,
      personId: row.personId,
      donationDate: row.donationDate,
      amount: row.amount,
      currency: row.currency,
      method: row.method,
      methodDetails: row.methodDetails,
      notes: row.notes,
      memo: row.memo,
      entryTime: row.entryTime,
      enteredBy: row.enteredBy,
      status: row.status || "complete",
      transactionId: row.transactionId
    };
    if (row.fundName !== undefined) result.fund = { id: row.fundId, name: row.fundName, amount: row.fundAmount };
    return result;
  }

  public async loadByTransactionId(churchId: string, transactionId: string): Promise<Donation | null> {
    const row = (await getDb().selectFrom("donations").selectAll()
      .where("churchId", "=", churchId)
      .where("transactionId", "=", transactionId)
      .limit(1)
      .executeTakeFirst()) ?? null;
    return row ? this.rowToModel(row) : null;
  }

  // Which of these gateway ids already have a gift. One read per 500 ids, so a long import range stays quick.
  public async loadRecordedTransactionIds(churchId: string, transactionIds: string[]): Promise<Set<string>> {
    const recorded = new Set<string>();
    for (let i = 0; i < transactionIds.length; i += 500) {
      const rows = await getDb().selectFrom("donations").select("transactionId")
        .where("churchId", "=", churchId)
        .where("transactionId", "in", transactionIds.slice(i, i + 500))
        .execute();
      rows.forEach((row) => recorded.add(row.transactionId!));
    }
    return recorded;
  }

  // The gateway message lives on eventLogs, which keys off the gateway customer rather than the
  // donation, so the newest failure event for that donor is the closest available match.
  public async loadFailed(churchId: string) {
    const result = await sql<DonationRow>`
      SELECT d.*, (
        SELECT e.message FROM eventLogs e
        INNER JOIN customers c ON c.id = e.customerId AND c.churchId = e.churchId
        WHERE e.churchId = d.churchId AND c.personId = d.personId AND e.eventType LIKE '%failed%'
        ORDER BY e.created DESC LIMIT 1
      ) as gatewayMessage
      FROM donations d
      WHERE d.churchId = ${churchId} AND d.status = 'failed'
      ORDER BY d.donationDate DESC`.execute(getDb());
    return result.rows;
  }

  public async loadFailedByAge(daysOld: number) {
    const result = await sql<Donation>`
      SELECT * FROM donations
      WHERE status = 'failed'
        AND donationDate >= DATE_SUB(CURDATE(), INTERVAL ${daysOld + 2} DAY)
        AND donationDate < DATE_SUB(CURDATE(), INTERVAL ${daysOld - 1} DAY)`.execute(getDb());
    return result.rows;
  }

  public async updateStatus(churchId: string, transactionId: string, status: string): Promise<void> {
    // Only the call that moves an unpaid gift to complete announces it, so a webhook and a retry landing together announce it once.
    let paid = false;
    if (status === "refunded") {
      const refund = await withChurchTransaction(async () => {
        const donation = await this.loadByTransactionId(churchId, transactionId);
        if (!donation) return null;
        const amount = await this.refundInFull(donation, await new FundDonationRepo().loadByDonationId(churchId, donation.id));
        return amount === null ? null : { id: donation.id, amount };
      });
      if (refund) await this.announceRefund(churchId, refund.id, refund.amount);
      return;
    }
    if (status === "complete") {
      const result = await getDb().updateTable("donations").set({ status: "complete" }).where("churchId", "=", churchId).where("transactionId", "=", transactionId).where("status", "in", ["pending", "failed"]).executeTakeFirst();
      paid = Number(result?.numUpdatedRows ?? 0) > 0;
    }
    await getDb().updateTable("donations").set({ status: status as DonationStatus }).where("churchId", "=", churchId).where("transactionId", "=", transactionId).execute();
    if (paid) await this.announcePaid(await this.loadByTransactionId(churchId, transactionId));
  }

  // Takes a partial refund off the gift: its amount drops, and each fund gets a negative row for its share. Every total,
  // report and statement adds up those same numbers, so they all come out net, and the rows keep what was sent back.
  public async applyRefund(churchId: string, donationId: string, refund: { id: string; amount?: number; total?: number }): Promise<void> {
    const sentBack = await withChurchTransaction(async (): Promise<number | null> => {
      const row = await this.load(churchId, donationId);
      if (!row || row.status === "refunded") return null;
      const donation = this.rowToModel(row);
      const fundDonationRepo = new FundDonationRepo();
      const rows = await fundDonationRepo.loadByDonationId(churchId, donationId);
      const firstId = deterministicId(churchId, "fundDonation", donationId, "refund", refund.id, 0);
      if (rows.some((r) => r.id === firstId)) return null;

      const unit = DonationRepo.minorUnit(donation.currency);
      const units = (amount: number | string | null | undefined) => Math.round(Number(amount || 0) * unit);
      const gross = rows.filter((r) => units(r.amount) > 0);
      const alreadyRefunded = -rows.reduce((sum, r) => sum + Math.min(units(r.amount), 0), 0);
      const refunded = refund.total !== undefined ? units(refund.total) - alreadyRefunded : units(refund.amount);
      if (refunded <= 0) return null;
      if (refunded >= units(donation.amount)) return this.refundInFull(donation, rows);

      // A gift stored without funds would show only the refund in fund totals, so it gets its General Fund row first.
      if (gross.length === 0) {
        const general = await new FundRepo().getOrCreateGeneral(churchId);
        gross.push(await fundDonationRepo.save({ churchId, donationId, fundId: general.id, amount: donation.amount }));
      }
      const grossTotal = gross.reduce((sum, r) => sum + units(r.amount), 0);
      let left = refunded;
      const refundRows: FundDonation[] = gross.map((r, i) => {
        const share = i === gross.length - 1 ? left : Math.min(left, Math.round((refunded * units(r.amount)) / grossTotal));
        left -= share;
        return { id: deterministicId(churchId, "fundDonation", donationId, "refund", refund.id, i), churchId, donationId, fundId: r.fundId, amount: -share / unit };
      });
      await fundDonationRepo.createAll(refundRows);
      await getDb().updateTable("donations").set({ amount: (units(donation.amount) - refunded) / unit }).where("churchId", "=", churchId).where("id", "=", donationId).execute();
      return refunded / unit;
    });
    if (sentBack !== null) await this.announceRefund(churchId, donationId, sentBack);
  }

  // Totals skip a refunded gift by its status, so it goes back to showing what was given.
  // Returns what this refund sent back, or null when the gift was already refunded, here or by an overlapping delivery.
  private async refundInFull(donation: Donation, rows: FundDonation[]): Promise<number | null> {
    if (donation.status === "refunded") return null;
    const { churchId, id } = donation;
    const refunds = rows.filter((r) => Number(r.amount) < 0);
    const unit = DonationRepo.minorUnit(donation.currency);
    const amount = refunds.reduce((sum, r) => sum - Math.round(Number(r.amount) * unit), Math.round(Number(donation.amount || 0) * unit)) / unit;
    if (refunds.length > 0) await getDb().deleteFrom("fundDonations").where("churchId", "=", churchId).where("id", "in", refunds.map((r) => r.id)).execute();
    const result = await getDb().updateTable("donations").set({ status: "refunded", ...(refunds.length > 0 ? { amount } : {}) }).where("churchId", "=", churchId).where("id", "=", id)
      .where((eb) => eb.or([eb("status", "is", null), eb("status", "<>", "refunded")])).executeTakeFirst();
    return Number(result?.numUpdatedRows ?? 0) > 0 ? Number(donation.amount || 0) : null;
  }

  // refundAmount is what this refund sent back. The gift itself shows what is left of it, or once fully refunded what was given.
  private async announceRefund(churchId: string, donationId: string, refundAmount: number): Promise<void> {
    const row = await this.load(churchId, donationId);
    if (row) await WebhookDispatcher.emit(churchId, "donation.refunded", { ...this.rowToModel(row), refundAmount });
  }

  // Minor units in one of the currency: 100 cents, but 1 for the yen.
  private static minorUnit(currency?: string | null): number {
    try {
      return 10 ** new Intl.NumberFormat("en", { style: "currency", currency: currency || "usd" }).resolvedOptions().maximumFractionDigits;
    } catch {
      return 100;
    }
  }

  // A bank payment that did not clear: pending -> failed. Only one of two overlapping deliveries changes the row.
  public async failPending(churchId: string, transactionId: string): Promise<boolean> {
    const result = await getDb().updateTable("donations").set({ status: "failed" }).where("churchId", "=", churchId).where("transactionId", "=", transactionId).where("status", "=", "pending").executeTakeFirst();
    return Number(result?.numUpdatedRows ?? 0) > 0;
  }

  // A settled bank payment or a retried card is a gift from now on: subscribers hear it was paid, and Donation triggers
  // that skipped it while unpaid run.
  private async announcePaid(donation: Donation | null): Promise<void> {
    if (!donation) return;
    await WebhookDispatcher.emit(donation.churchId, "donation.completed", donation);
    if (DonationRepo.canTrigger(donation)) await InternalEventBus.publish(donation.churchId, DONATION_READY, donation);
  }

  // Claims a failed gift for one retry: failed -> pending. Only one of two overlapping retries changes the row.
  public async claimRetry(churchId: string, id: string): Promise<boolean> {
    const result = await getDb().updateTable("donations").set({ status: "pending" }).where("churchId", "=", churchId).where("id", "=", id).where("status", "=", "failed").executeTakeFirst();
    return Number(result?.numUpdatedRows ?? 0) > 0;
  }

  // A retry that did not charge hands the gift back: pending -> failed, original transaction id kept.
  public async releaseRetry(churchId: string, id: string): Promise<void> {
    await getDb().updateTable("donations").set({ status: "failed" }).where("churchId", "=", churchId).where("id", "=", id).where("status", "=", "pending").execute();
  }

  // A retried failed gift was paid by a new gateway transaction: the row moves to that id and turns complete.
  public async completeRetry(churchId: string, id: string, transactionId: string): Promise<boolean> {
    const result = await getDb().updateTable("donations").set({ status: "complete", transactionId }).where("churchId", "=", churchId).where("id", "=", id).where("status", "in", ["failed", "pending"]).executeTakeFirst();
    const completed = Number(result?.numUpdatedRows ?? 0) > 0;
    if (completed) await this.announcePaid(await this.loadByTransactionId(churchId, transactionId));
    return completed;
  }

  public convertToModel(_churchId: string, data: DonationRow) {
    return this.rowToModel(data);
  }

  public convertAllToModel(_churchId: string, data: DonationRow[]) {
    return data.map((d) => this.rowToModel(d));
  }

  public convertAllToSummary(_churchId: string, data: Pick<DonationWeekRow, "week" | "fundName" | "totalAmount">[]) {
    const result: WeeklyDonationSummary[] = [];
    data.forEach((d) => {
      const week = d.week;
      let weekRow: WeeklyDonationSummary = ArrayHelper.getOne(result, "week", week);
      if (weekRow === null) {
        weekRow = { week, donations: [] };
        result.push(weekRow);
      }
      weekRow.donations!.push({ fund: { name: d.fundName }, totalAmount: d.totalAmount });
    });
    return result;
  }

  public convertAllToPersonSummary(_churchId: string, data: DonationPersonFundRow[]) {
    const result: { personId: string; totalAmount: number; funds: { [fundName: string]: number }[] }[] = [];
    const checkDecimals = (value: number) => {
      if (value === Math.floor(value)) {
        return value;
      } else {
        return +value.toFixed(2);
      }
    };

    const peopleIds = ArrayHelper.getIds(data, "personId");
    peopleIds.forEach((id) => {
      let totalAmount: number = 0;
      const funds: { [fundName: string]: number }[] = [];
      const personDonations = ArrayHelper.getAll(data, "personId", id);
      personDonations.forEach((pd) => {
        totalAmount += pd.fundAmount;
      });
      const fundIds = ArrayHelper.getIds(personDonations, "fundId");
      fundIds.forEach((fuId) => {
        let totalFundAmount: number = 0;
        const fundBasedRecords = ArrayHelper.getAll(personDonations, "fundId", fuId);
        fundBasedRecords.forEach((r) => {
          totalFundAmount += r.fundAmount;
        });
        funds.push({ [fundBasedRecords[0].fundName]: checkDecimals(totalFundAmount) });
      });
      result.push({ personId: id, totalAmount: checkDecimals(totalAmount), funds });
    });

    // for anonymous donations
    const anonDonations = ArrayHelper.getAll(data, "personId", null);
    if (anonDonations.length > 0) {
      let totalAmount: number = 0;
      const funds: { [fundName: string]: number }[] = [];
      anonDonations.forEach((ad) => {
        totalAmount += ad.fundAmount;
      });
      const fundIds = ArrayHelper.getIds(anonDonations, "fundId");
      fundIds.forEach((fuId) => {
        let totalFundAmount: number = 0;
        const fundBasedRecords = ArrayHelper.getAll(anonDonations, "fundId", fuId);
        fundBasedRecords.forEach((r) => {
          totalFundAmount += r.fundAmount;
        });
        funds.push({ [fundBasedRecords[0].fundName]: checkDecimals(totalFundAmount) });
      });
      result.push({ personId: null, totalAmount: checkDecimals(totalAmount), funds });
    }

    return result;
  }
}
