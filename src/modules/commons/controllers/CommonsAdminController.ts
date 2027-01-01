import { controller, httpGet, httpPost } from "inversify-express-utils";
import type { results } from "inversify-express-utils";
import express from "express";
import { COMMONS_PRODUCT_LABELS } from "@churchapps/helpers";
import { CommonsBaseController } from "./CommonsBaseController.js";
import { Environment, Permissions } from "../../../shared/helpers/index.js";
import { ASSET_TYPES } from "../helpers/AssetTypes.js";
import { parseContributors } from "../helpers/ContributorsHelper.js";
import { audioKeysToAdd, baseName, packageDirFrom } from "../helpers/PackageLayout.js";
import { CommonsMailHelper, ContentLibraryHelper, DuplicateHelper, isServerAdmin, PublishHelper, QualityHelper, ReviewerHelper, userNames, type Reviewer } from "../helpers/index.js";
import { SongPackageHelper } from "../helpers/SongPackageHelper.js";
import { parseSongScores } from "../helpers/SongScoreHelper.js";
import { CommonsMauticHelper } from "../helpers/CommonsMauticHelper.js";
import { Repos } from "../repositories/index.js";

const MAX_LISTENED_KEYS = 12;
const KEY_RE = /^[A-G][#b]?m?$/;

const REJECT_REASONS = [
  "quality",
  "duplicate",
  "licensing",
  "ccli",
  "ai",
  "offtopic",
  "incomplete",
  "other"
];
const RESOLUTIONS = ["upheld", "dismissed", "duplicate"];
const REMOVE_REASONS = ["copyright", "policy"];

function parseQualityDetail(v: unknown): unknown {
  if (!v) return undefined;
  if (typeof v === "object") return v;
  if (typeof v === "string") {
    try { return JSON.parse(v); } catch { return undefined; }
  }
  return undefined;
}

function submissionPreviewUrl(hasPreview: boolean, submissionId: string): string | undefined {
  const root = (Environment.worshipCommonsRoot || "").replace(/\/$/, "");
  if (!hasPreview || !root) return undefined;
  return `${root}/preview/submission/${submissionId}?token=${ContentLibraryHelper.previewToken(submissionId)}`;
}

const RIGHTS_RE = /GEMA|PRS|publisher|licensing admin/i;

@controller("/commons/admin")
export class CommonsAdminController extends CommonsBaseController {
  // lets the SPA decide what to render without provoking a 401 on every load
  @httpGet("/status")
  public async status(req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      // the WorshipCommons site's user-level token has no church permissions, so a server admin is looked up there
      const admin = !!au.id && (au.checkAccess(Permissions.server.admin) || (!au.churchId && await isServerAdmin(au.id)));
      const musicEditor = ReviewerHelper.isMusicEditor(au);
      if (!admin && !musicEditor) return { admin: false, musicEditor: false };
      return { admin, musicEditor, pendingCount: await this.repos.submission.countByStatus("pending") };
    });
  }

  @httpGet("/types")
  public async types(req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => Object.values(ASSET_TYPES).map((t) => ({ key: t.key, label: t.label, product: t.product, productLabel: COMMONS_PRODUCT_LABELS[t.product], hasPreview: !!t.previewUrl })));
  }

  /** The one queue: every pending submission across every product, oldest first. */
  @httpGet("/submissions")
  public async submissions(req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!ReviewerHelper.canReview(au)) return this.json({}, 401);
      const product = req.query.product?.toString();
      const assetTypes = product ? Object.values(ASSET_TYPES).filter((t) => t.product === product).map((t) => t.key) : undefined;
      const rows = await this.repos.submission.loadQueue({ status: req.query.status?.toString() || "pending", assetType: req.query.assetType?.toString(), assetTypes, page: Number(req.query.page) || 1 });
      const names = await userNames(rows.flatMap((r) => [r.submittedBy, r.publisherUserId]));
      // the published library, once, so a duplicate is caught even when a different writer sent the original
      const library = rows.length ? await this.repos.song.loadPublishedForDuplicates() : [];
      const stats: Record<string, { total: number; approved: number }> = {};
      const titles: Record<string, { assetId: string; name: string }[]> = {};
      const out = [];
      for (const r of rows) {
        const userId = r.submittedBy || "";
        stats[userId] ||= await this.repos.submission.countSubmitterStats(userId);
        if (!titles[userId]) {
          const [pending, assets] = await Promise.all([
            this.repos.submission.loadMine(userId, "pending"),
            this.repos.asset.loadByPublisher(userId)
          ]);
          const listed: { assetId: string; name: string }[] = [];
          for (const s of pending) listed.push({ assetId: s.assetId || "", name: s.payload?.name || s.assetName || "" });
          for (const a of assets) if (a.status === "published" || a.status === "pending") listed.push({ assetId: a.id || "", name: a.name || "" });
          titles[userId] = listed;
        }
        const files = await this.repos.assetFile.loadBySubmission(r.id || "");
        const def = ASSET_TYPES[r.assetType || ""];
        const title = r.payload?.name || r.assetName || "";
        const detail = r.payload?.detail;
        out.push({
          ...r,
          payload: undefined,
          qualityDetail: parseQualityDetail(r.payload?.qualityDetail),
          rightsFlag: RIGHTS_RE.test(String(r.payload?.detail?.proAnswer || "")),
          possibleDuplicate: !r.publishedSubmissionId && (titles[userId].some((t) => t.assetId !== (r.assetId || "") && DuplicateHelper.similarName(title, t.name))
            || (r.assetType === "song" && DuplicateHelper.matches({ title, writer: r.payload?.detail?.writer, firstLine: DuplicateHelper.firstLine(r.payload?.detail?.chordPro || "") }, library.filter((s) => s.id !== (r.assetId || "")), 1).length > 0)),
          typeLabel: def?.label || r.assetType,
          product: def?.product,
          productLabel: def ? COMMONS_PRODUCT_LABELS[def.product] : undefined,
          submittedByName: names[r.submittedBy || ""],
          publisherName: names[r.publisherUserId || ""],
          submitterStats: stats[userId],
          isNewAsset: !r.publishedSubmissionId,
          isThirdParty: r.publisherUserId !== r.submittedBy && !r.byCoPublisher,
          filesChanged: PublishHelper.fileSummary(files),
          song: r.assetType === "song" ? { writer: detail?.writer, songKey: detail?.songKey, bpm: detail?.bpm, firstLine: DuplicateHelper.firstLine(detail?.chordPro || "") } : undefined
        });
      }
      return out;
    });
  }

  @httpGet("/submissions/:id")
  public async submission(req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!ReviewerHelper.canReview(au)) return this.json({}, 401);
      const sub = await this.repos.submission.loadById(String(req.params.id));
      if (!sub) return this.json({}, 404);
      const asset = await this.repos.asset.loadById(sub.assetId || "");
      if (!asset) return this.json({}, 404);
      const apiBase = ContentLibraryHelper.requestApiBase(req);
      const proposed = await this.repos.assetFile.loadBySubmission(sub.id || "");
      const files = [];
      for (const f of proposed) files.push({ ...f, url: f.action === "remove" ? undefined : await ContentLibraryHelper.signedPendingUrl(sub.id || "", f.name || "", apiBase) });
      const liveFiles = await this.repos.assetFile.loadLive(asset.id || "");
      const livePayload = asset.publishedSubmissionId ? await PublishHelper.editablePayload(this.repos, asset) : undefined;
      const publisherIds = await this.repos.asset.loadPublisherIds(asset);
      const names = await userNames([sub.submittedBy, ...publisherIds]);
      const def = ASSET_TYPES[asset.assetType || ""];
      const contributors = asset.assetType === "song" ? parseContributors((await this.repos.song.loadSatellite(asset.id || ""))?.contributors) : [];
      return {
        ...sub,
        typeLabel: def?.label || asset.assetType,
        product: def?.product,
        assetType: asset.assetType,
        assetName: asset.name,
        assetStatus: asset.status,
        isNewAsset: !asset.publishedSubmissionId,
        isThirdParty: !publisherIds.includes(sub.submittedBy || ""),
        submittedByName: names[sub.submittedBy || ""],
        submitterStats: await this.repos.submission.countSubmitterStats(sub.submittedBy || ""),
        files,
        live: { ...asset, publisherName: publisherIds.map((id) => names[id]).join(", "), files: liveFiles, fileUrls: ContentLibraryHelper.fileUrls(asset, liveFiles), payload: livePayload, contributors },
        diff: { fields: PublishHelper.diffFields(livePayload, sub.payload), files: PublishHelper.fileSummary(proposed) },
        qualityDetail: parseQualityDetail(sub.payload?.qualityDetail),
        detailFields: def?.detailFields || [],
        attestations: def?.attestations || [],
        previewUrl: submissionPreviewUrl(!!def?.previewUrl, sub.id || "")
      };
    });
  }

  @httpPost("/submissions/:id/approve")
  public async approve(req: express.Request<{ id: string }, {}, { note?: string; declineFiles?: { name?: string; reason?: string }[] }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!ReviewerHelper.canReview(au)) return this.json({}, 401);
      const sub = await this.repos.submission.loadById(String(req.params.id));
      if (!sub) return this.json({}, 404);
      if (sub.status !== "pending") return this.json({ errors: [`submission is ${sub.status}`] }, 400);
      const asset = await this.repos.asset.loadById(sub.assetId || "");
      if (!asset || asset.status === "removed") return this.json({ errors: ["asset was removed"] }, 400);
      const proposed = await this.repos.assetFile.loadBySubmission(sub.id || "");
      if (!au.checkAccess(Permissions.server.admin)) {
        const livePayload = asset.publishedSubmissionId ? await PublishHelper.editablePayload(this.repos, asset) : undefined;
        const rights = ReviewerHelper.rightsChange(livePayload, sub.payload, proposed);
        if (rights) return this.json({ errors: [`Rights changes need a server admin (${rights})`] }, 403);
      }
      const liveNames = (await this.repos.assetFile.loadLive(asset.id || "")).map((f) => baseName(f.name)); // proposed names are flat
      const requiredRoles = (ASSET_TYPES[asset.assetType || ""]?.files || []).filter((f) => f.required).map((f) => f.role);
      const { declined, error } = ReviewerHelper.parseDeclined(req.body?.declineFiles, proposed, liveNames, requiredRoles);
      if (error) return this.json({ errors: [error] }, 400);
      await PublishHelper.approve(this.repos, sub, asset, au.id, req.body?.note?.slice(0, 500), declined);
      if (asset.assetType === "song") for (const id of await this.repos.asset.loadPublisherIds(asset)) void CommonsMauticHelper.syncWriter(this.repos, id);
      return { status: "approved", assetId: asset.id, declined: declined.map((d) => d.name) };
    });
  }

  /** pending → draft with a note the submitter can act on; nothing is published or discarded. */
  @httpPost("/submissions/:id/request-changes")
  public async requestChanges(req: express.Request<{ id: string }, {}, { note?: string }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!ReviewerHelper.canReview(au)) return this.json({}, 401);
      const note = String(req.body?.note || "").trim().slice(0, 500);
      if (!note) return this.json({ errors: ["note is required"] }, 400);
      const sub = await this.repos.submission.loadById(String(req.params.id));
      if (!sub) return this.json({}, 404);
      if (sub.status !== "pending") return this.json({ errors: [`submission is ${sub.status}`] }, 409);
      await PublishHelper.requestChanges(this.repos, sub, au.id, note);
      return { status: "draft" };
    });
  }

  @httpPost("/submissions/:id/reject")
  public async reject(req: express.Request<{ id: string }, {}, { reason?: string; note?: string }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!ReviewerHelper.canReview(au)) return this.json({}, 401);
      const reason = String(req.body?.reason || "");
      const note = String(req.body?.note || "").trim().slice(0, 500);
      if (!REJECT_REASONS.includes(reason) || !note) return this.json({ errors: ["reason and note are required"] }, 400);
      const sub = await this.repos.submission.loadById(String(req.params.id));
      if (!sub) return this.json({}, 404);
      if (sub.status !== "pending") return this.json({ errors: [`submission is ${sub.status}`] }, 400);
      const asset = await this.repos.asset.loadById(sub.assetId || "");
      await PublishHelper.reject(this.repos, sub, asset, au.id, reason, note);
      return { status: "rejected" };
    });
  }

  // signature-gated rather than JWT-gated: review players and <img> tags never send the Authorization header
  @httpGet("/pending-files/:submissionId/:name")
  public async pendingFile(req: express.Request, res: express.Response): Promise<unknown> {
    const submissionId = String(req.params.submissionId);
    const name = String(req.params.name);
    if (!ContentLibraryHelper.verify(submissionId, name, Number(req.query.exp), String(req.query.sig || ""))) {
      res.status(404).json({});
      return;
    }
    const repos = await this.getRepos<Repos>();
    const sub = await repos.submission.loadById(submissionId);
    if (!sub || !["draft", "pending"].includes(sub.status || "")) {
      res.status(404).json({});
      return;
    }
    const file = await ContentLibraryHelper.readPending(submissionId, name);
    if (!file) {
      res.status(404).json({});
      return;
    }
    res.setHeader("Content-Type", file.contentType);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
    res.setHeader("Cache-Control", "private, max-age=300");
    res.send(file.buffer);
  }

  @httpGet("/reports")
  public async reports(req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.server.admin)) return this.adminOnly(au);
      const reports = await this.repos.report.loadAll(req.query.status?.toString(), req.query.reason?.toString());
      const assets = await this.repos.asset.loadByIds([...new Set(reports.map((r) => r.assetId).filter((id): id is string => !!id))]);
      const byId = new Map(assets.map((a) => [a.id, a]));
      return reports.map((r) => ({ ...r, assetName: byId.get(r.assetId || "")?.name, assetStatus: byId.get(r.assetId || "")?.status }));
    });
  }

  @httpPost("/reports/:id/claim")
  public async claim(req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.server.admin)) return this.adminOnly(au);
      const report = await this.repos.report.loadById(String(req.params.id));
      if (!report) return this.json({}, 404);
      if (report.status !== "open") return this.json({ errors: [`report is ${report.status}`] }, 400);
      await this.repos.report.update(report.id || "", { status: "reviewing", reviewedBy: au.id });
      return { status: "reviewing" };
    });
  }

  @httpPost("/reports/:id/resolve")
  public async resolve(req: express.Request<{ id: string }, {}, { resolution?: string; note?: string; action?: string }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.server.admin)) return this.adminOnly(au);
      const resolution = String(req.body?.resolution || "");
      const action = String(req.body?.action || "none");
      if (!RESOLUTIONS.includes(resolution) || !["none", "unpublish", "remove"].includes(action)) return this.json({ errors: ["resolution and action are required"] }, 400);
      const report = await this.repos.report.loadById(String(req.params.id));
      if (!report) return this.json({}, 404);
      if (report.status === "resolved") return this.json({ errors: ["report is resolved"] }, 400);
      const asset = report.assetId ? await this.repos.asset.loadById(report.assetId) : undefined;
      if (action !== "none" && !asset) return this.json({ errors: ["report is not linked to an asset"] }, 400);
      const reason = report.reason === "copyright" ? "copyright" : "policy";
      let tookDown = false;
      if (asset && action === "remove" && asset.status !== "removed") { await PublishHelper.remove(this.repos, asset, reason); tookDown = true; }
      if (asset && action === "unpublish" && asset.status === "published") { await this.repos.asset.update(asset.id || "", { status: "unpublished", unpublishedAt: new Date(), removedReason: reason }); tookDown = true; }
      const note = String(req.body?.note || "").slice(0, 500);
      await this.repos.report.update(report.id || "", { status: "resolved", resolution, resolutionNote: note, reviewedBy: au.id, reviewedAt: new Date() });
      if (asset && tookDown) await CommonsMailHelper.notifyTakedown(asset, report, await this.repos.asset.loadPublisherIds(asset)).catch((e) => console.error("[CommonsMailHelper] takedown failed:", e));
      await CommonsMailHelper.notifyReportResolved({ ...report, resolutionNote: note }, resolution).catch((e) => console.error("[CommonsMailHelper] report resolved failed:", e));
      return { status: "resolved" };
    });
  }

  @httpGet("/assets")
  public async assets(req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.server.admin)) return this.adminOnly(au);
      const assets = await this.repos.asset.adminSearch({ q: req.query.q?.toString(), status: req.query.status?.toString(), assetType: req.query.assetType?.toString(), page: Number(req.query.page) || 1 });
      const publisherIds = await this.repos.asset.loadPublisherIdsFor(assets);
      const names = await userNames(Object.values(publisherIds).flat());
      return assets.map((a) => {
        const publishers = (publisherIds[a.id || ""] || []).map((id) => ({ id, name: names[id] }));
        return { ...a, publishers, publisherName: publishers.map((p) => p.name).join(", "), typeLabel: ASSET_TYPES[a.assetType || ""]?.label || a.assetType };
      });
    });
  }

  /** Replaces an asset's publishers. The first id is the primary publisher; the rest co-publish it. */
  @httpPost("/assets/:id/publishers")
  public async setPublishers(req: express.Request<{ id: string }, {}, { userIds?: unknown }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.server.admin)) return this.adminOnly(au);
      const asset = await this.repos.asset.loadById(String(req.params.id));
      if (!asset) return this.json({}, 404);
      const raw = req.body?.userIds;
      if (!Array.isArray(raw) || raw.length > 20 || raw.some((id) => typeof id !== "string" || !/^[A-Za-z0-9_-]{11}$/.test(id))) return this.json({ errors: ["userIds must be a list of up to 20 user ids"] }, 400);
      const userIds = [...new Set(raw as string[])];
      const before = await this.repos.asset.loadPublisherIds(asset);
      await this.repos.asset.setPublishers(asset.id || "", userIds, au.id);
      // counts move for everyone added or dropped
      if (asset.assetType === "song") for (const id of new Set([...before, ...userIds])) void CommonsMauticHelper.syncWriter(this.repos, id);
      const names = await userNames(userIds);
      return { publishers: userIds.map((id) => ({ id, name: names[id] })) };
    });
  }

  @httpGet("/authors")
  public async authors(req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.server.admin)) return this.adminOnly(au);
      const q = String(req.query.q || "").trim();
      if (q.length < 2) return [];
      const authors = await this.repos.author.search(q);
      const names = await userNames(authors.map((a) => a.userId || "").filter(Boolean));
      return authors.map((a) => ({ id: a.id, name: a.name, userId: a.userId || null, userName: a.userId ? names[a.userId] : null }));
    });
  }

  /**
   * Links an account to a writer so it can edit that writer's bio, links and support links, or unlinks it (userId null).
   * The writer is named, not picked by id: a co-writer may have no row yet. An account has one writer page, and a
   * writer already linked must be unlinked first, so a page never changes hands in one click.
   */
  @httpPost("/authors/link")
  public async linkAuthor(req: express.Request<{}, {}, { name?: unknown; userId?: unknown }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.server.admin)) return this.adminOnly(au);
      const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
      const raw = req.body?.userId ?? null;
      const userId = typeof raw === "string" ? raw : null;
      if (!name || name.length > 255) return this.json({ errors: ["name is required"] }, 400);
      if (raw !== null && !/^[A-Za-z0-9_-]{11}$/.test(userId || "")) return this.json({ errors: ["userId must be a user id, or null to unlink"] }, 400);
      const existing = await this.repos.author.loadByName(name);
      if (userId === null) {
        if (!existing) return this.json({}, 404);
        await this.repos.author.update(existing.id || "", { userId: null });
        return { id: existing.id, name: existing.name, userId: null, userName: null };
      }
      if (existing?.userId && existing.userId !== userId) return this.json({ errors: [`${existing.name} is already linked to another account. Unlink it first.`] }, 409);
      const own = await this.repos.author.loadByUserId(userId);
      if (own && own.id !== existing?.id) return this.json({ errors: [`This account is already linked to ${own.name}. Unlink it first.`] }, 409);
      const id = existing?.id || await this.repos.author.findOrCreate(name);
      await this.repos.author.update(id, { userId });
      const names = await userNames([userId]);
      return { id, name: existing?.name || name, userId, userName: names[userId] };
    });
  }

  @httpPost("/assets/:id/unpublish")
  public async unpublish(req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.server.admin)) return this.adminOnly(au);
      const asset = await this.repos.asset.loadById(String(req.params.id));
      if (!asset) return this.json({}, 404);
      if (asset.status !== "published") return this.json({ errors: [`asset is ${asset.status}`] }, 400);
      await this.repos.asset.update(asset.id || "", { status: "unpublished", unpublishedAt: new Date(), removedReason: "policy" });
      return { status: "unpublished" };
    });
  }

  @httpPost("/assets/:id/republish")
  public async republish(req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.server.admin)) return this.adminOnly(au);
      const asset = await this.repos.asset.loadById(String(req.params.id));
      if (!asset) return this.json({}, 404);
      if (asset.status !== "unpublished") return this.json({ errors: [`asset is ${asset.status}`] }, 400);
      await this.repos.asset.update(asset.id || "", { status: "published", unpublishedAt: null, removedReason: null });
      return { status: "published" };
    });
  }

  @httpPost("/assets/:id/remove")
  public async remove(req: express.Request<{ id: string }, {}, { reason?: string }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.server.admin)) return this.adminOnly(au);
      const reason = String(req.body?.reason || "");
      if (!REMOVE_REASONS.includes(reason)) return this.json({ errors: ["reason must be copyright or policy"] }, 400);
      const asset = await this.repos.asset.loadById(String(req.params.id));
      if (!asset) return this.json({}, 404);
      if (asset.status === "removed") return this.json({ errors: ["asset is already removed"] }, 400);
      await PublishHelper.remove(this.repos, asset, reason);
      return { status: "removed" };
    });
  }

  @httpPost("/assets/:id/feature")
  public async feature(req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.server.admin)) return this.adminOnly(au);
      const asset = await this.repos.asset.loadById(String(req.params.id));
      if (!asset) return this.json({}, 404);
      const featured = !asset.featured;
      await this.repos.asset.update(asset.id || "", { featured });
      return { featured };
    });
  }

  /**
   * The listen gate: a reviewer records the keys they heard. Covering every published key of a package that
   * serves a score, chords and slides makes it sunday-ready; an empty list clears back to the computed tier.
   */
  @httpPost("/songs/:id/listen")
  public async listen(req: express.Request<{ id: string }, {}, { keys?: unknown }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!ReviewerHelper.canReview(au)) return this.json({}, 401);
      const raw = Array.isArray(req.body?.keys) ? req.body.keys : null;
      if (!raw) return this.json({ errors: ["keys must be an array"] }, 400);
      const keys = [...new Set(raw.map((k) => String(k).trim()))].filter(Boolean);
      if (keys.length > MAX_LISTENED_KEYS || keys.some((k) => !KEY_RE.test(k))) return this.json({ errors: ["keys must be note names like G, Bb or F#m"] }, 400);
      const song = await this.repos.song.loadById(String(req.params.id));
      if (!song || song.status === "removed") return this.json({}, 404);
      const files = await this.repos.assetFile.loadLive(song.id || "");
      const urls = ContentLibraryHelper.fileUrls({ assetType: "song", id: song.id }, files, song.portraitKey);
      const hasScore = !!(urls.score || urls.abc);
      const base = SongPackageHelper.baseConfidence({ hasScore, scoreSource: song.scoreSource, hasChords: !!song.hasChords });
      const published = SongPackageHelper.parseKeys(song.publishedKeys);
      const publishedKeys = published.length ? published : song.songKey ? [song.songKey] : [];
      const covered = publishedKeys.length > 0 && publishedKeys.every((k) => keys.includes(k));
      const ready = keys.length > 0 && covered && hasScore && !!song.hasChords && !!urls.slides;
      await this.repos.song.update(song.id || "", keys.length
        ? { listenedKeys: JSON.stringify(keys), sundayReadyBy: au.id, sundayReadyAt: new Date(), confidence: ready ? "sunday-ready" : base }
        : { listenedKeys: null, sundayReadyBy: null, sundayReadyAt: null, confidence: base });
      const fresh = await this.repos.song.loadById(song.id || "");
      return await SongPackageHelper.detail(fresh || song, urls, { readText: async (name) => (await ContentLibraryHelper.readKey(ContentLibraryHelper.fileKey({ assetType: "song", id: song.id }, files, name)))?.buffer.toString("utf8") ?? null });
    });
  }

  /** Register pipeline audio already in the bucket (titled stems zip, instrumental, preview) that seed skipped. */
  @httpPost("/sync-audio")
  public async syncAudio(req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.server.admin)) return this.adminOnly(au);
      const songs = await this.repos.song.loadPublishedSummaries();
      const filesBy = await this.repos.assetFile.loadLiveMany(songs.map((s) => s.id || "").filter(Boolean));
      let scanned = 0, added = 0;
      for (const song of songs) {
        const files = filesBy[song.id || ""] || [];
        if (!files.some((f) => /\/output\/audio(\/|\.zip$)/i.test(f.name || ""))) continue;
        const dir = packageDirFrom(files, song.id);
        if (!dir) continue;
        scanned++;
        const listed = await ContentLibraryHelper.listLiveKeys(`${ContentLibraryHelper.packagePrefix(dir)}/output/audio`);
        for (const name of audioKeysToAdd(dir, listed, files.map((f) => f.name || ""))) {
          await this.repos.assetFile.create({ assetId: song.id, name, action: "add" });
          added++;
        }
      }
      return { scanned, added };
    });
  }

  /** The content repo's publish job (tools/publish-approved.mjs) calls this after pushing output/ for these songs. */
  @httpPost("/sync-output")
  public async syncOutput(req: express.Request<{}, {}, { ids?: unknown }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.server.admin)) return this.adminOnly(au);
      const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(String).filter(Boolean) : [];
      // ponytail: 20 per call fits the 30s Lambda (one S3 listing each); the job sends batches
      if (!ids.length || ids.length > 20) return this.json({ errors: ["ids: 1 to 20 song ids"] }, 400);
      const out: Record<string, { added: number; removed: number } | null> = {};
      for (const id of ids) out[id] = await PublishHelper.syncOutput(this.repos, id);
      return out;
    });
  }

  /**
   * Loads the scores the content repo computed (tools/scores.mjs push). Each song named has its rows replaced.
   * A song this database does not hold is skipped and named in the reply.
   */
  @httpPost("/song-scores")
  public async songScores(req: express.Request<{}, {}, { doctrine?: unknown; singability?: unknown }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.server.admin)) return this.adminOnly(au);
      const { doctrine, singability, error } = parseSongScores(req.body);
      if (error) return this.json({ errors: [error] }, 400);
      const ids = [...new Set([...doctrine, ...singability].map((r) => r.songId))];
      const known = new Set((await this.repos.asset.loadByIds(ids)).map((a) => a.id || ""));
      const keep = <T extends { songId: string }>(rows: T[]) => rows.filter((r) => known.has(r.songId));
      await this.repos.songScore.replaceDoctrine(keep(doctrine));
      await this.repos.songScore.replaceSingability(keep(singability));
      return { doctrine: keep(doctrine).length, singability: keep(singability).length, skipped: ids.filter((id) => !known.has(id)) };
    });
  }

  @httpPost("/score-missing")
  public async scoreMissing(req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.server.admin)) return this.adminOnly(au);
      // ponytail: 8 per call fits the 30s Lambda; caller loops until remaining is 0
      if (!QualityHelper.configured()) return this.json({ errors: ["OPENAI_API_KEY is not configured; scoring would be heuristic-only"] }, 503);
      const songs = await this.repos.song.loadUnscored(8);
      let scored = 0;
      for (const s of songs) {
        const files = await this.repos.assetFile.loadLive(s.id || "");
        const fields = await QualityHelper.score({ ...s, fileRoles: files.map((f) => ContentLibraryHelper.role(f.name || "")) });
        if (fields.qualityScore != null) {
          await this.repos.song.update(s.id || "", fields);
          scored++;
        }
      }
      return { scored, remaining: (await this.repos.song.loadUnscored(1)).length };
    });
  }

  /** Reports, visibility, featuring and rebuilds stay with server admins; a music editor gets a 403 they can read, everyone else the usual 401. */
  private adminOnly(au: Reviewer): results.JsonResult {
    return ReviewerHelper.isMusicEditor(au) ? this.json({ errors: ["Server admin required"] }, 403) : this.json({}, 401);
  }
}
