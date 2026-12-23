import { injectable } from "inversify";
import { sql } from "kysely";
import { UniqueIdHelper } from "@churchapps/apihelper";
import { getDb } from "../db/index.js";
import type { SubmissionRow } from "../db/DatabaseTypes.js";
import { Submission } from "../models/index.js";
import { NEW_PACKAGE_TYPES } from "../helpers/SubmitValidation.js";

export interface QueueFilter {
  status?: string;
  assetType?: string;
  assetTypes?: string[];
  page?: number;
  pageSize?: number;
}

/** Queue rows carry the joined asset columns the admin list needs. */
export interface QueueRow extends Submission {
  assetType?: string;
  assetName?: string;
  assetStatus?: string;
  publisherUserId?: string;
  publishedSubmissionId?: string;
  /** The submitter co-publishes the asset (1/0). */
  byCoPublisher?: number;
}

const parseJson = <V>(v: V | string): V => (typeof v === "string" ? JSON.parse(v) as V : v);

type StoredRow<T extends Submission> = Omit<T, "payload" | "filesChanged"> & Pick<SubmissionRow, "payload" | "filesChanged">;

function fromRow<T extends Submission>(row: StoredRow<T> | undefined): T {
  if (!row) return undefined;
  return { ...row, payload: parseJson(row.payload) || {}, filesChanged: row.filesChanged ? parseJson(row.filesChanged) : undefined } as T;
}

@injectable()
export class SubmissionRepo {
  public async create(sub: Submission): Promise<Submission> {
    sub.id = UniqueIdHelper.shortId();
    sub.status = "draft";
    await getDb().insertInto("submissions").values({
      id: sub.id,
      assetId: sub.assetId,
      submittedBy: sub.submittedBy,
      status: "draft",
      type: sub.type || "new",
      payload: JSON.stringify(sub.payload || {}),
      note: sub.note
    }).execute();
    return sub;
  }

  public async loadById(id: string): Promise<Submission | undefined> {
    return fromRow(await getDb().selectFrom("submissions").selectAll().where("id", "=", id).executeTakeFirst());
  }

  public async loadMine(userId: string, status?: string): Promise<QueueRow[]> {
    let q = this.joined().where("submissions.submittedBy", "=", userId);
    if (status) q = q.where("submissions.status", "=", status);
    return (await q.orderBy("submissions.createdAt", "desc").execute()).map((r) => fromRow<QueueRow>(r));
  }

  public async loadByAsset(assetId: string, statuses?: string[]): Promise<Submission[]> {
    let q = getDb().selectFrom("submissions").selectAll().where("assetId", "=", assetId);
    if (statuses?.length) q = q.where("status", "in", statuses);
    return (await q.orderBy("createdAt", "asc").execute()).map((r) => fromRow(r));
  }

  public async loadPendingForAsset(assetId: string): Promise<Submission | undefined> {
    return fromRow(await getDb().selectFrom("submissions").selectAll().where("assetId", "=", assetId).where("status", "=", "pending").executeTakeFirst());
  }

  /** The one moderation queue: pending submissions across every product, best triage score first, then oldest. */
  public async loadQueue(filter: QueueFilter): Promise<QueueRow[]> {
    const pageSize = Math.min(Math.max(filter.pageSize || 100, 1), 500);
    const page = Math.max(filter.page || 1, 1);
    let q = this.joined().where("submissions.status", "=", filter.status || "pending");
    if (filter.assetType) q = q.where("assets.assetType", "=", filter.assetType);
    if (filter.assetTypes) q = filter.assetTypes.length ? q.where("assets.assetType", "in", filter.assetTypes) : q.where(sql<boolean>`1 = 0`);
    const rows = await q.orderBy("submissions.triageScore", "desc").orderBy("submissions.submittedAt", "asc").orderBy("submissions.createdAt", "asc").limit(pageSize).offset((page - 1) * pageSize).execute();
    return rows.map((r) => fromRow<QueueRow>(r));
  }

  public async loadHistory(assetId: string): Promise<Submission[]> {
    return (await getDb().selectFrom("submissions").selectAll().where("assetId", "=", assetId).where("status", "=", "approved")
      .orderBy("reviewedAt", "asc").orderBy("createdAt", "asc").execute()).map((r) => fromRow(r));
  }

  public async countApproved(assetId: string): Promise<number> {
    const row = await getDb().selectFrom("submissions").select(sql<number>`count(*)`.as("n")).where("assetId", "=", assetId).where("status", "=", "approved").executeTakeFirst();
    return Number(row?.n || 0);
  }

  public async countByUser(userId: string, status: string): Promise<number> {
    const row = await getDb().selectFrom("submissions").select(sql<number>`count(*)`.as("n")).where("submittedBy", "=", userId).where("status", "=", status).executeTakeFirst();
    return Number(row?.n || 0);
  }

  public async countByStatus(status: string): Promise<number> {
    const row = await getDb().selectFrom("submissions").select(sql<number>`count(*)`.as("n")).where("status", "=", status).executeTakeFirst();
    return Number(row?.n || 0);
  }

  /** Published songs with an approval in the last `days`: the only ones whose output/ the content repo's publish job may have just pushed. */
  public async loadRecentlyApprovedSongIds(days: number): Promise<string[]> {
    const rows = await getDb().selectFrom("submissions").innerJoin("assets", "assets.id", "submissions.assetId").select("submissions.assetId").distinct()
      .where("submissions.status", "=", "approved").where("assets.assetType", "=", "song").where("assets.status", "=", "published")
      .where("submissions.reviewedAt", ">", sql<Date>`date_sub(now(), interval ${days} day)`).execute();
    return rows.map((r) => r.assetId).filter((id): id is string => !!id);
  }

  public async countPendingOlderThan(hours: number): Promise<number> {
    const row = await getDb().selectFrom("submissions").select(sql<number>`count(*)`.as("n")).where("status", "=", "pending")
      .where("submittedAt", "<", sql<Date>`date_sub(now(), interval ${hours} hour)`).executeTakeFirst();
    return Number(row?.n || 0);
  }

  /** New-package submissions the user has ever sent for review — the lifetime song cap counts these. */
  public async countSongsByUser(userId: string): Promise<number> {
    const row = await getDb().selectFrom("submissions").select(sql<number>`count(*)`.as("n"))
      .where("submittedBy", "=", userId).where("status", "!=", "draft").where("type", "in", [...NEW_PACKAGE_TYPES]).executeTakeFirst();
    return Number(row?.n || 0);
  }

  /** New songs the user sent for review in the last few hours — a burst here usually means a fake account. */
  public async countNewSongsSubmittedSince(userId: string, hours: number): Promise<number> {
    const row = await getDb().selectFrom("submissions").select(sql<number>`count(*)`.as("n"))
      .where("submittedBy", "=", userId).where("type", "=", "new").where("status", "!=", "draft")
      .where("submittedAt", ">=", sql<Date>`date_sub(now(), interval ${hours} hour)`).executeTakeFirst();
    return Number(row?.n || 0);
  }

  public async countSubmitterStats(userId: string): Promise<{ total: number; approved: number }> {
    const row = await getDb().selectFrom("submissions")
      .select([sql<number>`count(*)`.as("total"), sql<number>`sum(status = 'approved')`.as("approved")])
      .where("submittedBy", "=", userId).where("status", "in", ["approved", "rejected"]).executeTakeFirst();
    return { total: Number(row?.total || 0), approved: Number(row?.approved || 0) };
  }

  /** draft → pending, refused (false) when the draft is gone or another pending submission targets the asset. */
  public async submit(id: string, assetId: string, triageScore: number | null): Promise<boolean> {
    const result = await sql`update submissions set status = 'pending', submittedAt = now(), triageScore = ${triageScore}
      where id = ${id} and status = 'draft'
      and not exists (select 1 from (select 1 from submissions where assetId = ${assetId} and status = 'pending') as p)`.execute(getDb());
    return Number(result.numAffectedRows || 0) > 0;
  }

  public async update(id: string, fields: Partial<Submission>): Promise<void> {
    const values: Partial<SubmissionRow> = { ...fields };
    if (fields.payload !== undefined) values.payload = JSON.stringify(fields.payload);
    if (fields.filesChanged !== undefined) values.filesChanged = JSON.stringify(fields.filesChanged);
    await getDb().updateTable("submissions").set(values).where("id", "=", id).execute();
  }

  public async delete(id: string): Promise<void> {
    await getDb().deleteFrom("submissions").where("id", "=", id).execute();
  }

  /** Restarts a draft's retention clock. One statement on the stored JSON, so it cannot overwrite a save landing at the same time. */
  public async touchDraft(id: string): Promise<void> {
    await getDb().updateTable("submissions")
      .set({ payload: sql<string>`json_remove(json_set(payload, '$.draftEditedAt', ${new Date().toISOString()}), '$.deletionWarnedAt')` })
      .where("id", "=", id).where("status", "=", "draft").execute();
  }

  /** Records that the writer was told. Skipped when the draft was edited or sent since it was loaded. */
  public async markDeletionWarned(sub: Submission): Promise<void> {
    await getDb().updateTable("submissions")
      .set({ payload: sql<string>`json_set(payload, '$.deletionWarnedAt', ${new Date().toISOString()})` })
      .where("id", "=", sub.id || "").where("status", "=", "draft")
      .where(sql<boolean>`coalesce(json_unquote(json_extract(payload, '$.draftEditedAt')), '') = ${sub.payload?.draftEditedAt || ""}`).execute();
  }

  /** Drafts at least `days` old that no reviewer sent back; MaintenanceHelper reads their real last activity. */
  public async loadOldDrafts(days: number): Promise<Submission[]> {
    return (await getDb().selectFrom("submissions").selectAll().where("status", "=", "draft")
      .where((eb) => eb.or([eb("reviewReason", "is", null), eb("reviewReason", "!=", "changes")]))
      .where("createdAt", "<", sql<Date>`date_sub(now(), interval ${days} day)`).execute()).map((r) => fromRow(r));
  }

  private joined() {
    // left join: rejecting a never-published song deletes its asset, and the writer still needs to see that row on /my-songs
    return getDb().selectFrom("submissions").leftJoin("assets", "assets.id", "submissions.assetId")
      .select([
        "submissions.id",
        "submissions.assetId",
        "submissions.submittedBy",
        "submissions.status",
        "submissions.type",
        "submissions.payload",
        "submissions.note",
        "submissions.triageScore",
        "submissions.filesChanged",
        "submissions.reviewedBy",
        "submissions.reviewedAt",
        "submissions.reviewReason",
        "submissions.reviewNote",
        "submissions.createdAt",
        "submissions.submittedAt",
        "assets.assetType as assetType",
        sql<string>`coalesce(assets.name, json_unquote(json_extract(submissions.payload, '$.name')))`.as("assetName"),
        "assets.status as assetStatus",
        "assets.publisherUserId as publisherUserId",
        sql<number>`exists(select 1 from assetPublishers ap where ap.assetId = submissions.assetId and ap.userId = submissions.submittedBy)`.as("byCoPublisher"),
        "assets.publishedSubmissionId as publishedSubmissionId"
      ]);
  }
}
