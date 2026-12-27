import { Asset, AssetFile, Submission, SubmissionPayload } from "../models/index.js";
import { Repos } from "../repositories/Repos.js";
import { Environment } from "../../../shared/helpers/index.js";
import { ASSET_TYPES } from "./AssetTypes.js";
import { CommonsMailHelper } from "./CommonsMailHelper.js";
import { ContentLibraryHelper } from "./ContentLibraryHelper.js";
import { MusicHelper } from "./MusicHelper.js";
import { findByBase, packageRole } from "./PackageLayout.js";
import { PublishHelper } from "./PublishHelper.js";
import { QualityHelper } from "./QualityHelper.js";
import { RightsHelper } from "./RightsHelper.js";
import { SongPackageHelper } from "./SongPackageHelper.js";
import { isUploadableName, licensesFor, MAX_PENDING_PER_USER, NEW_PACKAGE_TYPES, normalizeTags, songLimitFor, notAcceptedMessage, resultingFileNames, submissionType, validateSubmission, ValidationContext } from "./SubmitValidation.js";

export interface Actor { id?: string; churchId?: string; }
export type Outcome<T> = { ok: true; value: T } | { ok: false; status: number; error: string; errors?: string[] };
const fail = (status: number, error: string | string[]): Outcome<never> =>
  Array.isArray(error) ? { ok: false, status, error: error[0] || "", errors: error } : { ok: false, status, error };

/** The submission lifecycle, shared by the submissions controller and the legacy shims. */
export class SubmissionHelper {
  /** The proposal type a payload carries against this asset (payload.type, else the contract default). */
  static typeOf(payload: SubmissionPayload | undefined, asset: Asset | undefined): string {
    return submissionType(payload, !asset?.publishedSubmissionId);
  }

  static async createDraft(repos: Repos, au: Actor, body: { assetId?: string; assetType?: string; payload?: SubmissionPayload; note?: string }): Promise<Outcome<{ submission: Submission; asset: Asset }>> {
    const payload = body.payload || {};
    let asset: Asset | undefined;
    if (body.assetId) {
      asset = await repos.asset.loadById(body.assetId);
      if (!asset || asset.status === "removed") return fail(404, "asset not found");
      // Someone else's song is not public until it is first published.
      if (!asset.publishedSubmissionId && !(await repos.asset.isPublisher(asset, au.id))) return fail(404, "asset not found");
    } else {
      const def = ASSET_TYPES[body.assetType || ""];
      if (!def) return fail(400, "assetType is required");
      asset = await repos.asset.create({
        assetType: def.key,
        name: (payload.name || "").trim() || "Untitled",
        description: payload.description,
        tags: payload.tags,
        language: payload.language || "English",
        license: licensesFor(def, au.id, Environment.commonsLicenseGrants || "").includes(payload.license) ? payload.license : def.defaultLicense,
        publisherUserId: au.id,
        publisherChurchId: au.churchId,
        status: "pending"
      });
    }
    const submission = await repos.submission.create({ assetId: asset.id, submittedBy: au.id, type: this.typeOf(payload, asset), payload, note: body.note?.slice(0, 500) });
    return { ok: true, value: { submission, asset } };
  }

  /** Records (or re-records) a proposed file; the action is inferred from whether a live file of that name exists. */
  static async recordFile(repos: Repos, sub: Submission, asset: Asset, file: { name: string; sizeBytes?: number; contentHash?: string; action?: string }, uploadedBy?: string): Promise<Outcome<AssetFile>> {
    const def = ASSET_TYPES[asset.assetType || ""];
    if (!def || !isUploadableName(def, file.name)) return fail(400, notAcceptedMessage(def, file.name));
    const live = findByBase(await repos.assetFile.loadLive(asset.id || ""), asset.assetType, file.name);
    const action = file.action === "remove" ? "remove" : live ? "replace" : "add";
    if (action === "remove" && !live) return fail(400, `${file.name} is not a live file`);
    const row = await repos.assetFile.upsert({ assetId: asset.id, submissionId: sub.id, name: file.name, action, sizeBytes: file.sizeBytes, contentHash: file.contentHash, uploadedBy });
    return { ok: true, value: row };
  }

  static async storeInline(repos: Repos, sub: Submission, asset: Asset, name: string, contentType: string, buffer: Buffer, uploadedBy?: string): Promise<Outcome<AssetFile>> {
    if (!buffer.length) return fail(400, `${name} is empty`);
    const def = ASSET_TYPES[asset.assetType || ""];
    if (!def || !isUploadableName(def, name)) return fail(400, notAcceptedMessage(def, name));
    await ContentLibraryHelper.storePending(ContentLibraryHelper.pendingKey(sub.id || "", name), contentType || ContentLibraryHelper.contentTypeFor(name), buffer);
    return await this.recordFile(repos, sub, asset, { name, sizeBytes: buffer.length, contentHash: ContentLibraryHelper.sha256(buffer) }, uploadedBy);
  }

  static async removeFile(repos: Repos, sub: Submission, asset: Asset, name: string): Promise<void> {
    const row = await repos.assetFile.loadOne(asset.id || "", name, sub.id || null);
    if (row) await repos.assetFile.delete(row.id || "");
    await ContentLibraryHelper.removeKey(ContentLibraryHelper.pendingKey(sub.id || "", name));
  }

  /**
   * draft → pending: registry + proposal-type validation, upload presence, duplicate hash, rate limits, triage score, 409 on a competing pending submission.
   * byReviewer: the submitter is a reviewer submitting their own draft, so a song closed to community edits still takes it.
   */
  static async submit(repos: Repos, sub: Submission, asset: Asset, opts: { byReviewer?: boolean } = {}): Promise<Outcome<{ status: string }>> {
    if (sub.status !== "draft") return fail(400, "only drafts can be submitted");
    const def = ASSET_TYPES[asset.assetType || ""];
    if (!def) return fail(400, "unknown asset type");
    const payload: SubmissionPayload = { ...(sub.payload || {}), detail: { ...(sub.payload?.detail || {}) } };
    const type = this.typeOf(payload, asset);
    payload.type = type;
    delete payload.draftEditedAt; // retention stamps belong to the draft, not the record
    delete payload.deletionWarnedAt;
    const detail = payload.detail || {};
    if (type === "translation" && !detail.relationLabel) detail.relationLabel = `Translation (${payload.language || "English"})`;
    if (type === "arrangement" && !detail.relationLabel) detail.relationLabel = "Arrangement";

    const proposed = await repos.assetFile.loadBySubmission(sub.id || "");
    const live = await repos.assetFile.loadLive(asset.id || "");
    const ctx: ValidationContext = { type, note: sub.note, isNewAsset: !asset.publishedSubmissionId, licenses: licensesFor(def, sub.submittedBy || "", Environment.commonsLicenseGrants || "") };
    if ((type === "translation" || type === "arrangement") && detail.parentSongId) {
      const parent = await repos.asset.loadById(String(detail.parentSongId));
      // the original's license and every rights layer (a CC ND tune, a writer-held grant) must allow derivatives
      const layers = parent ? Object.values(SongPackageHelper.normalizeRights((await repos.song.loadSatellite(parent.id || ""))?.rights) || {}) : [];
      // the license still blocks everyone else; the account that published the original may translate it
      const licenseAllows = RightsHelper.allowsDerivatives([parent?.license, ...layers.map((l) => l?.license)]);
      const byUploader = type === "translation" && await repos.asset.isPublisher(parent, sub.submittedBy);
      ctx.parent = parent ? { status: parent.status, language: parent.language, derivativesAllowed: licenseAllows || byUploader } : null;
    }
    if (type === "removal" && asset.publishedSubmissionId) ctx.livePayload = (await repos.submission.loadById(asset.publishedSubmissionId))?.payload;
    if ((type === "correction" || type === "additionalFile" || type === "recording") && asset.publishedSubmissionId) {
      // the same snapshot the edit page starts from, so an untouched license compares equal
      ctx.livePayload = await PublishHelper.editablePayload(repos, asset);
      ctx.byPublisher = await repos.asset.isPublisher(asset, sub.submittedBy);
      ctx.communityEdits = RightsHelper.acceptsProposals(asset.license);
      ctx.byReviewer = !!opts.byReviewer;
    }
    const errors = validateSubmission(def, payload, proposed, live, ctx);
    if (errors.length) return fail(400, errors);
    for (const f of proposed) {
      if (f.action !== "remove" && !(await ContentLibraryHelper.exists(ContentLibraryHelper.pendingKey(sub.id || "", f.name || "")))) return fail(400, `${f.name} was not uploaded`);
    }
    const primary = proposed.find((f) => f.action !== "remove" && def.files.find((s) => s.required && s.role === packageRole(f.name)));
    if (primary?.contentHash) {
      const dup = await repos.assetFile.loadLiveByHash(primary.contentHash);
      if (dup && dup.assetId !== asset.id) return fail(409, "an identical file has already been published");
    }
    const userId = sub.submittedBy || "";
    if ((await repos.submission.countByUser(userId, "pending")) >= MAX_PENDING_PER_USER) return fail(429, `you already have ${MAX_PENDING_PER_USER} submissions waiting for review`);
    if (NEW_PACKAGE_TYPES.includes(type)) {
      const limit = songLimitFor(userId, Environment.commonsSongLimits || "");
      if ((await repos.submission.countSongsByUser(userId)) >= limit) return fail(429, `You've reached the ${limit}-song limit. Email ${Environment.supportEmail} to ask for more.`);
    }

    if (payload.tags !== undefined) payload.tags = normalizeTags(payload.tags);
    payload.licenseVersion = payload.licenseVersion || (payload.license === "PD" ? "CC0" : payload.license?.startsWith("CC-") ? "4.0" : "1.0");
    payload.attestationVersion = payload.attestationVersion || "1.1";
    payload.attestedAt = payload.attestedAt || new Date().toISOString();

    let triageScore: number | null = null;
    if (asset.assetType === "song" && type !== "removal") {
      const d = payload.detail || {};
      // must await: Lambda freezes after the response, fire-and-forget never completes
      const scored = await QualityHelper.score({
        id: asset.id,
        title: payload.name,
        writer: d.writer,
        chordPro: d.chordPro,
        scripture: d.scripture,
        themes: payload.tags,
        bpm: d.bpm,
        songKey: d.songKey,
        fileRoles: resultingFileNames(live, proposed).map((n) => packageRole(n))
      });
      triageScore = scored.qualityScore ?? null;
      if (scored.qualityDetail) {
        let qualityDetail: string | Record<string, unknown> | undefined = scored.qualityDetail;
        if (typeof qualityDetail === "string") {
          try { qualityDetail = JSON.parse(qualityDetail) as Record<string, unknown>; } catch { qualityDetail = undefined; }
        }
        if (qualityDetail) payload.qualityDetail = qualityDetail;
      }
      const keyNotes = await this.keyNotes(sub.id || "", proposed, payload);
      if (keyNotes.length) {
        const qd = (payload.qualityDetail && typeof payload.qualityDetail === "object" ? payload.qualityDetail : (payload.qualityDetail = {})) as { notes?: string };
        qd.notes = [qd.notes, ...keyNotes].filter(Boolean).join("; ");
      }
    }
    sub.payload = payload;
    sub.type = type;
    await repos.submission.update(sub.id || "", { payload, type });
    const moved = await repos.submission.submit(sub.id || "", asset.id || "", triageScore);
    if (!moved) {
      const pending = await repos.submission.loadPendingForAsset(asset.id || "");
      if (pending) return fail(409, `an edit by another contributor is already under review (${pending.id})`);
      return fail(400, "submission is no longer a draft");
    }
    await CommonsMailHelper.notifyReceived(sub).catch((e) => console.error("[CommonsMailHelper] received failed:", e));
    return { ok: true, value: { status: "pending" } };
  }

  /** Advisory reviewer notes when an uploaded tune's key disagrees with the stated key. Never blocks. */
  private static async keyNotes(submissionId: string, proposed: AssetFile[], payload: SubmissionPayload): Promise<string[]> {
    const names = proposed.filter((f) => f.action !== "remove").map((f) => f.name || "");
    if (!names.includes("tune.mid") && !names.includes("tune.abc")) return [];
    const detail = payload.detail || {};
    const songRoot = MusicHelper.keyRoot(detail.songKey || "");
    const chartRoot = MusicHelper.chordProKeyRoot(detail.chordPro || "") || songRoot;
    const notes: string[] = [];
    try {
      if (names.includes("tune.mid") && songRoot) {
        const file = await ContentLibraryHelper.readPending(submissionId, "tune.mid");
        const midiRoot = file ? MusicHelper.midiKeyRoot(file.buffer) : "";
        if (midiRoot && !MusicHelper.sameRoot(midiRoot, songRoot)) notes.push(`MIDI sounds like ${midiRoot}, song key is ${songRoot}`);
      }
      if (names.includes("tune.abc") && chartRoot) {
        const file = await ContentLibraryHelper.readPending(submissionId, "tune.abc");
        const abcRoot = file ? MusicHelper.abcKeyRoot(file.buffer.toString("utf8")) : "";
        if (abcRoot && !MusicHelper.sameRoot(abcRoot, chartRoot)) notes.push(`ABC is in ${abcRoot}, chart key is ${chartRoot}`);
      }
    } catch (e) {
      console.error("[SubmissionHelper] key check failed", submissionId, e);
    }
    return notes;
  }
}
