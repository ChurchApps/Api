import { Repos } from "../repositories/Repos.js";
import { CommonsMailHelper } from "./CommonsMailHelper.js";
import { PublishHelper } from "./PublishHelper.js";
import type { Submission } from "../models/index.js";

export const DOWNLOAD_RETENTION_DAYS = 90;
export const DRAFT_RETENTION_DAYS = 90;
// the writer is emailed this long before a draft goes; no draft is deleted sooner than this after its email
export const DRAFT_WARNING_DAYS = 14;
const DAY_MS = 24 * 60 * 60 * 1000;

/** The latest of: started, last edited or withdrawn, sent, reviewed. */
export function draftLastActive(sub: Submission): number {
  return Math.max(...[sub.createdAt, sub.payload?.draftEditedAt, sub.submittedAt, sub.reviewedAt].map((d) => (d ? new Date(d).getTime() || 0 : 0)));
}
// how long after an approve the timer keeps looking for the output/ the local publish job pushes
export const OUTPUT_SYNC_DAYS = 7;

/** Midnight housekeeping: the counters on assets are the permanent record, the dedupe rows and abandoned drafts are not. */
export class MaintenanceHelper {
  /**
   * Every 30 minutes: register what WorshipCommonsContent's tools/publish-approved.mjs pushed to output/ for recently
   * approved songs, so the job needs no API credentials. Idempotent; one S3 listing per song.
   */
  static async syncRecentOutput(repos: Repos): Promise<{ songs: number; added: number; removed: number }> {
    const out = { songs: 0, added: 0, removed: 0 };
    const failures: Error[] = [];
    for (const id of await repos.submission.loadRecentlyApprovedSongIds(OUTPUT_SYNC_DAYS)) {
      try {
        const r = await PublishHelper.syncOutput(repos, id);
        if (!r) continue;
        out.songs++;
        out.added += r.added;
        out.removed += r.removed;
      } catch (cause) {
        failures.push(new Error("Failed to register output for " + id, { cause }));
      }
    }
    if (failures.length) throw new AggregateError(failures, failures.map(e => e.message).join(", "));
    return out;
  }

  static async nightly(repos: Repos): Promise<{ prunedDownloads: number; deletedDrafts: number; warnedDrafts: number }> {
    const prunedDownloads = await repos.asset.pruneDownloads(DOWNLOAD_RETENTION_DAYS);
    const { deletedDrafts, warnedDrafts } = await this.expireDrafts(repos);
    try {
      const pending = await repos.submission.countByStatus("pending");
      if (pending > 0) {
        const stale = await repos.submission.countPendingOlderThan(72);
        await CommonsMailHelper.notifyReviewerDigest(pending, stale);
      }
    } catch (e) {
      console.error("[CommonsMailHelper] reviewer digest failed:", e);
    }
    return { prunedDownloads, deletedDrafts, warnedDrafts };
  }

  /**
   * An idle draft is deleted only after its writer was emailed and given DRAFT_WARNING_DAYS to come back. A draft a
   * reviewer sent back for changes is never deleted. A warning that could not be sent is tried again the next night.
   */
  private static async expireDrafts(repos: Repos): Promise<{ deletedDrafts: number; warnedDrafts: number }> {
    const daysSince = (time: number) => (Date.now() - time) / DAY_MS;
    const toWarn = new Map<string, Submission[]>();
    let deletedDrafts = 0, warnedDrafts = 0;
    for (const draft of await repos.submission.loadOldDrafts(DRAFT_RETENTION_DAYS - DRAFT_WARNING_DAYS)) {
      const idle = daysSince(draftLastActive(draft));
      if (draft.reviewReason === "changes" || idle < DRAFT_RETENTION_DAYS - DRAFT_WARNING_DAYS) continue;
      const warnedAt = new Date(draft.payload?.deletionWarnedAt || 0).getTime() || 0;
      if (!warnedAt) {
        const writer = draft.submittedBy || "";
        toWarn.set(writer, [...(toWarn.get(writer) || []), draft]);
      } else if (idle >= DRAFT_RETENTION_DAYS && daysSince(warnedAt) >= DRAFT_WARNING_DAYS) {
        const asset = await repos.asset.loadById(draft.assetId || "");
        await PublishHelper.discardProposed(repos, draft, asset, true);
        deletedDrafts++;
      }
    }
    for (const [writer, drafts] of toWarn) {
      if (!(await CommonsMailHelper.notifyDraftsExpiring(writer, drafts, DRAFT_WARNING_DAYS))) continue;
      for (const draft of drafts) await repos.submission.markDeletionWarned(draft);
      warnedDrafts += drafts.length;
    }
    return { deletedDrafts, warnedDrafts };
  }
}
