import { Asset, AssetFile, Song, Submission, SubmissionPayload } from "../models/index.js";
import { Repos } from "../repositories/Repos.js";
import { CommonsMailHelper } from "./CommonsMailHelper.js";
import { ContentLibraryHelper } from "./ContentLibraryHelper.js";
import { manifestHook, PUBLISH_HOOKS, PublishContext } from "./publishHooks/index.js";
import { userNames } from "./NamesHelper.js";
import { baseName, findByBase, isLegacyDir, isUploadedScore, outputKeys, packageDirFrom, packageKey, packageRole, songPackageDir } from "./PackageLayout.js";
import { SongPackageHelper } from "./SongPackageHelper.js";
import { DeclinedFile } from "./ReviewerHelper.js";
import { normalizeTags } from "./SubmitValidation.js";

const GENERIC_FIELDS = ["name", "description", "tags", "language", "license", "publisherChurchId"] as const;
// publisherChurchId is fixed when the asset is created; a proposal can't move it to another church.
const APPLIED_FIELDS = GENERIC_FIELDS.filter((k) => k !== "publisherChurchId");

// ponytail: no DB transaction — every step is idempotent (copy overwrites, delete is best-effort,
// the submission only flips to approved last), so a failed approve is simply retried.
export class PublishHelper {
  /** declined: partial approve — those proposed files are dropped instead of promoted, each with the reviewer's reason. */
  static async approve(repos: Repos, sub: Submission, asset: Asset, reviewerId: string, note?: string, declined: DeclinedFile[] = []): Promise<void> {
    if (sub.type === "removal") return await this.approveRemoval(repos, sub, asset, reviewerId, note);
    const payload = sub.payload || {};
    const generic: Partial<Asset> = {};
    for (const k of APPLIED_FIELDS) if (payload[k] !== undefined) generic[k] = payload[k];
    if (generic.tags !== undefined) generic.tags = normalizeTags(String(generic.tags));
    if (typeof generic.name === "string") generic.name = generic.name.trim(); // "My Father My Friend " came through
    await repos.asset.update(asset.id || "", generic);
    Object.assign(asset, generic);

    const proposed = await repos.assetFile.loadBySubmission(sub.id || "");
    const liveFiles = await repos.assetFile.loadLive(asset.id || "");
    // A song's files live in its package: the folder any live file already sits in, else the one this title,
    // language and license give a song landing in the layout for the first time (frozen from then on). Files
    // still in the legacy id-keyed folder keep serving until a re-upload supersedes them in the package.
    const packageDir = asset.assetType === "song" ? packageDirFrom(liveFiles, asset.id) || songPackageDir(asset) : null;
    const place = (name: string) => packageKey(packageDir, asset.assetType, name);
    // filesChanged names the live file by its stored name (catalog key), which is what history and the manifest describe
    const filesChanged: { name: string; action: string; reason?: string }[] = [];
    for (const f of proposed) {
      const name = f.name || ""; // pending names are flat; the package folder is decided here by role
      const decline = declined.find((d) => d.name === name);
      if (decline) {
        // the pending copy goes with the rest of the pending prefix below
        await repos.assetFile.delete(f.id || "");
        filesChanged.push({ name, action: "declined", reason: decline.reason });
        continue;
      }
      const liveName = place(name);
      const live = findByBase(liveFiles, asset.assetType, name);
      if (f.action === "remove") {
        await ContentLibraryHelper.removeKey(ContentLibraryHelper.liveKey(asset, live?.name || liveName));
        if (live) await repos.assetFile.delete(live.id || "");
        await repos.assetFile.delete(f.id || "");
        filesChanged.push({ name: live?.name || liveName, action: "remove" });
        continue;
      }
      const copied = await ContentLibraryHelper.promote(ContentLibraryHelper.pendingKey(sub.id || "", name), ContentLibraryHelper.liveKey(asset, liveName));
      if (!copied) throw new Error(`pending file missing: ${name}`);
      // a live file of the same basename in another folder (a seeded output/composition/score.musicxml under an uploaded
      // sources/score.musicxml) is superseded, not kept beside the upload
      if (live) {
        if (live.name !== liveName) await ContentLibraryHelper.removeKey(ContentLibraryHelper.liveKey(asset, live.name || ""));
        await repos.assetFile.delete(live.id || "");
      }
      await repos.assetFile.update(f.id || "", { submissionId: null, action: "add", name: liveName });
      filesChanged.push({ name: liveName, action: live ? "replace" : "add" });
    }

    const version = (await repos.submission.countApproved(asset.id || "")) + 1;
    const names = await userNames([asset.publisherUserId, sub.submittedBy]);
    const ctx: PublishContext = {
      asset,
      submission: sub,
      detail: payload.detail || {},
      files: await repos.assetFile.loadLive(asset.id || ""),
      filesChanged,
      version,
      publisherName: names[asset.publisherUserId || ""],
      submitterName: names[sub.submittedBy || ""],
      repos,
      // hooks may name a file flat or with its folder; either way it lands where the layout says. Reads try the
      // registered file first, then the package, then the legacy folder a pre-cut-over song may still hold it in.
      readFile: async (name) => {
        const keys = [
          ContentLibraryHelper.fileKey(asset, ctx.files, name),
          ContentLibraryHelper.liveKey(asset, place(name)),
          ContentLibraryHelper.liveKey(asset, packageKey(null, asset.assetType, name))
        ];
        for (const key of [...new Set(keys)]) {
          const found = await ContentLibraryHelper.readKey(key);
          if (found) return found.buffer;
        }
        return null;
      },
      writeFile: async (name, contentType, body) => {
        const liveName = place(name);
        await ContentLibraryHelper.store(ContentLibraryHelper.liveKey(asset, liveName), contentType, body);
        await repos.assetFile.upsert({ assetId: asset.id, submissionId: null, name: liveName, action: "add", sizeBytes: body.length, contentHash: ContentLibraryHelper.sha256(body), uploadedBy: null });
        ctx.files = await repos.assetFile.loadLive(asset.id || "");
      }
    };
    await PUBLISH_HOOKS[asset.assetType || ""]?.onPublish(ctx);
    await manifestHook.onPublish(ctx);

    const now = new Date();
    // An unpublished asset stays down; putting it back up is the republish action, not a side effect of an edit.
    if (asset.status === "unpublished") await repos.asset.update(asset.id || "", { publishedSubmissionId: sub.id });
    else await repos.asset.update(asset.id || "", { status: "published", publishedAt: asset.publishedAt || now, publishedSubmissionId: sub.id, unpublishedAt: null, removedReason: null });
    await repos.submission.update(sub.id || "", { status: "approved", reviewedBy: reviewerId, reviewedAt: now, reviewNote: note || null, filesChanged });
    await ContentLibraryHelper.removePrefix(ContentLibraryHelper.pendingPrefix(sub.id || ""));
    // A song whose package has no output/ yet is not finished until the content repo's publish job builds it; the
    // writer hears when syncOutput first registers that build, so the link they get shows the finished song.
    const awaitingBuild = !!packageDir && !isLegacyDir(packageDir) && !ctx.files.some((f) => (f.name || "").startsWith(`${packageDir}/output/`));
    if (!awaitingBuild) await CommonsMailHelper.notifyApproved(sub, asset.id || "", declined).catch((e) => console.error("[CommonsMailHelper] approved failed:", e));
  }

  /** pending → draft with the reviewer's note; proposed files stay put so the submitter can keep working on the draft. */
  static async requestChanges(repos: Repos, sub: Submission, reviewerId: string, note: string): Promise<void> {
    await repos.submission.update(sub.id || "", { status: "draft", reviewedBy: reviewerId, reviewedAt: new Date(), reviewReason: "changes", reviewNote: note });
    await CommonsMailHelper.notifyChangesRequested(sub, note).catch((e) => console.error("[CommonsMailHelper] changes requested failed:", e));
  }

  /** An approved removal request unpublishes the asset: files, satellite and history stay so a republish is one status flip. */
  private static async approveRemoval(repos: Repos, sub: Submission, asset: Asset, reviewerId: string, note?: string): Promise<void> {
    const now = new Date();
    if (asset.status === "published") await repos.asset.update(asset.id || "", { status: "unpublished", unpublishedAt: now, removedReason: "publisher" });
    await repos.submission.update(sub.id || "", { status: "approved", reviewedBy: reviewerId, reviewedAt: now, reviewNote: note || null, filesChanged: [] });
    await repos.assetFile.deleteBySubmission(sub.id || "");
    await ContentLibraryHelper.removePrefix(ContentLibraryHelper.pendingPrefix(sub.id || ""));
    await CommonsMailHelper.notifyApproved(sub, asset.id || "").catch((e) => console.error("[CommonsMailHelper] approved failed:", e));
  }

  static async reject(repos: Repos, sub: Submission, asset: Asset | undefined, reviewerId: string, reason: string, note: string): Promise<void> {
    await repos.submission.update(sub.id || "", { status: "rejected", reviewedBy: reviewerId, reviewedAt: new Date(), reviewReason: reason, reviewNote: note });
    await this.discardProposed(repos, sub, asset);
    await CommonsMailHelper.notifyRejected(sub, reason, note).catch((e) => console.error("[CommonsMailHelper] rejected failed:", e));
  }

  /** Withdraw / delete: drops the proposed files and, when nothing was ever published, the asset itself. */
  static async discardProposed(repos: Repos, sub: Submission, asset: Asset | undefined, deleteSubmission = false): Promise<void> {
    await ContentLibraryHelper.removePrefix(ContentLibraryHelper.pendingPrefix(sub.id || ""));
    await repos.assetFile.deleteBySubmission(sub.id || "");
    if (deleteSubmission) await repos.submission.delete(sub.id || "");
    if (asset && asset.status === "pending") {
      const others = (await repos.submission.loadByAsset(asset.id || "", ["draft", "pending"])).filter((s) => s.id !== sub.id);
      if (!others.length) {
        await repos.assetFile.deleteByAsset(asset.id || "");
        await repos.asset.delete(asset.id || "");
      }
    }
  }

  /** Terminal takedown: files gone, id kept so links 410 with the reason. A work's shared files are never the song's to delete. */
  static async remove(repos: Repos, asset: Asset, reason: string): Promise<void> {
    await ContentLibraryHelper.removePrefix(ContentLibraryHelper.livePrefix(asset));
    const packageDir = packageDirFrom(await repos.assetFile.loadLive(asset.id || ""), asset.id);
    if (packageDir) await ContentLibraryHelper.removePrefix(ContentLibraryHelper.packagePrefix(packageDir));
    for (const sub of await repos.submission.loadByAsset(asset.id || "", ["draft", "pending"])) {
      await ContentLibraryHelper.removePrefix(ContentLibraryHelper.pendingPrefix(sub.id || ""));
      await repos.submission.update(sub.id || "", { status: "withdrawn" });
    }
    await repos.assetFile.deleteByAsset(asset.id || "");
    await repos.asset.update(asset.id || "", { status: "removed", removedReason: reason });
  }

  /** The content repo's draft_score.py writes a tune.abc from the MIDI and marks its manifest row "generated" until a musician checks it. */
  private static async isDraftAbc(id: string, name: string): Promise<boolean> {
    const raw = await ContentLibraryHelper.readKey(ContentLibraryHelper.liveKey({ assetType: "song", id }, name.replace(/[^/]*$/, "manifest.json")));
    const manifest = SongPackageHelper.parseJson<{ files?: { file: string; obtainedVia?: string }[] }>(raw?.buffer.toString("utf8"));
    return !!manifest?.files?.some((f) => f.file === "tune.abc" && f.obtainedVia === "generated");
  }

  /**
   * After the content repo's publish job pushed a song's output/: register every generated file that is there, drop
   * the rows of any that are gone, and fill what the new files tell the song row (a score built from tune.abc, the
   * sing time). Returns null when the song has no pipeline package to read.
   */
  static async syncOutput(repos: Repos, id: string): Promise<{ added: number; removed: number } | null> {
    const files = await repos.assetFile.loadLive(id);
    const dir = packageDirFrom(files, id);
    if (!dir || isLegacyDir(dir)) return null;
    const prefix = ContentLibraryHelper.packagePrefix(dir);
    const timing = `${dir}/sources/timing.json`;
    const listed = outputKeys(dir, [...await ContentLibraryHelper.listLiveKeys(`${prefix}/output`), ...await ContentLibraryHelper.listLiveKeys(`${prefix}/sources/timing.json`)]);
    const registered = files.filter((f) => (f.name || "").startsWith(`${dir}/output/`) || f.name === timing);
    const add = listed.filter((n) => !registered.some((f) => f.name === n));
    // generate.mjs always writes output/, so an empty listing means the package is not in the bucket (a takedown,
    // a key the listing cannot see) — never that every generated file was retired. Leave the rows alone.
    const isOutput = (n?: string) => (n || "").startsWith(`${dir}/output/`);
    const gone = listed.some(isOutput) ? registered.filter((f) => !listed.includes(f.name || "")) : [];
    for (const name of add) await repos.assetFile.create({ assetId: id, name, action: "add" });
    for (const f of gone) await repos.assetFile.delete(f.id || "");
    // the song's first build: approve held the writer's email for this moment
    if (!registered.some((f) => isOutput(f.name)) && add.some(isOutput)) await this.notifyBuilt(repos, id);

    const song = await repos.song.loadSatellite(id);
    if (song) {
      const names = listed.map(baseName);
      const fields: Partial<Song> = {};
      // a built score comes from sources/tune.abc (generate.mjs) or, with no ABC, is transcribed from the master recording
      // (pack/build.py) — the catalog's generated-from-midi; an uploaded score was already "master" at approve
      if (!song.scoreSource && names.includes("score.musicxml")) {
        // output/composition/tune.abc is drawn from an uploaded score, so the upload is asked first
        const abc = files.find((f) => baseName(f.name) === "tune.abc");
        const scoreSource = files.some((f) => isUploadedScore(f.name)) ? "master" : abc && !(await PublishHelper.isDraftAbc(id, abc.name || "")) ? "abc" : "midi";
        fields.scoreSource = scoreSource;
        if (song.confidence !== "sunday-ready") fields.confidence = SongPackageHelper.baseConfidence({ hasScore: true, scoreSource, hasChords: !!song.hasChords });
      }
      if (names.includes("duration.json")) {
        const raw = await ContentLibraryHelper.readKey(ContentLibraryHelper.liveKey({ assetType: "song", id }, `${dir}/output/composition/duration.json`));
        const duration = SongPackageHelper.parseJson<{ seconds?: number; basis?: string }>(raw?.buffer.toString("utf8"));
        const seconds = Math.round(Number(duration?.seconds));
        // an estimate fills a gap, or follows an edit of the words (added verses make a longer song); a measured length
        // (the recording, its timing.json) replaces an earlier estimate and is never replaced by one
        if (seconds > 0 && seconds !== song.singTimeSeconds) {
          const measured = !String(duration?.basis || "").startsWith("estimate");
          const wasMeasured = listed.includes(timing) || files.some((f) => baseName(f.name).startsWith("master."));
          if (!song.singTimeSeconds || measured || (!wasMeasured && await this.lastEditChangedLyrics(repos, id))) fields.singTimeSeconds = seconds;
        }
      }
      // a tempo or key the pack read off the recording (tools/pack/build.py stamps song.json) fills a blank one
      if (!song.bpm || !song.songKey) {
        const raw = await ContentLibraryHelper.readKey(ContentLibraryHelper.liveKey({ assetType: "song", id }, `${dir}/song.json`));
        const pkg = SongPackageHelper.parseJson<{ bpm?: number; key?: string }>(raw?.buffer.toString("utf8"));
        if (!song.bpm && Number(pkg?.bpm) > 0) fields.bpm = Math.round(Number(pkg?.bpm));
        if (!song.songKey && pkg?.key) fields.songKey = String(pkg.key);
      }
      if (Object.keys(fields).length) await repos.song.update(id, fields);
    }
    return { added: add.length, removed: gone.length };
  }

  private static async lastEditChangedLyrics(repos: Repos, id: string): Promise<boolean> {
    const [before, last] = (await repos.submission.loadHistory(id)).slice(-2);
    return !!last && this.diffFields(before.payload, last.payload).some((d) => d.key === "detail.chordPro");
  }

  /** The approval email approve deferred: the latest approved submission, with the files the reviewer declined. */
  private static async notifyBuilt(repos: Repos, id: string): Promise<void> {
    const sub = (await repos.submission.loadHistory(id)).pop();
    if (!sub) return;
    const declined = (sub.filesChanged || []).filter((f) => f.action === "declined").map((f) => ({ name: f.name, reason: f.reason || "" }));
    await CommonsMailHelper.notifyApproved(sub, id, declined).catch((e) => console.error("[CommonsMailHelper] approved failed:", e));
  }

  /** A catalog seed's "Imported" record: written once at import (some with mojibake) and never rewritten, while commons-up keeps the rows current. */
  static isImportRecord(sub: Submission | undefined): boolean {
    return !!sub && sub.note === "Imported" && !sub.reviewedBy;
  }

  /**
   * The editable snapshot: the published submission's payload, or one rebuilt from the row + satellite.
   * A catalog song still on its import record is rebuilt from the rows, the copy churches actually see.
   */
  static async editablePayload(repos: Repos, asset: Asset): Promise<SubmissionPayload> {
    if (asset.publishedSubmissionId) {
      const published = await repos.submission.loadById(asset.publishedSubmissionId);
      if (published?.payload && !this.isImportRecord(published)) return published.payload;
    }
    const payload: SubmissionPayload = { name: asset.name, description: asset.description, tags: asset.tags, language: asset.language, license: asset.license, publisherChurchId: asset.publisherChurchId, detail: {} };
    if (asset.assetType === "song") {
      const s = await repos.song.loadById(asset.id || "");
      // licenseVersion carried, or submit stamps a default over the song's own (a writer grant's "permissions")
      if (s?.licenseVersion) payload.licenseVersion = s.licenseVersion;
      if (s) {
        payload.detail = {
          writer: s.writer,
          year: s.year,
          songKey: s.songKey,
          bpm: s.bpm,
          timeSignature: s.timeSignature,
          scripture: s.scripture,
          scriptureText: s.scriptureText,
          chordPro: s.chordPro,
          videoUrl: s.videoUrl,
          parentSongId: s.parentSongId,
          relationLabel: s.relationLabel,
          proAnswer: s.proAnswer,
          ccli: s.ccli,
          certified: true
        };
      }
    }
    return payload;
  }

  /** Field-level diff between two payloads (generic + detail), for the review drawer and history. */
  static diffFields(from: SubmissionPayload | undefined, to: SubmissionPayload | undefined): { key: string; from: unknown; to: unknown }[] {
    const flat = (p?: SubmissionPayload) => {
      const out: Record<string, unknown> = {};
      for (const k of GENERIC_FIELDS) out[k] = p?.[k];
      for (const [k, v] of Object.entries(p?.detail || {})) out[`detail.${k}`] = v;
      return out;
    };
    const a = flat(from);
    const b = flat(to);
    const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])];
    return keys.filter((k) => JSON.stringify(a[k] ?? null) !== JSON.stringify(b[k] ?? null)).map((k) => ({ key: k, from: a[k], to: b[k] }));
  }

  static fileSummary(files: AssetFile[]): { name: string; action: string; role: string }[] {
    return files.map((f) => ({ name: f.name || "", action: f.action || "add", role: packageRole(f.name) }));
  }

  /** The approved-submission timeline of an asset — GET /assets/:id/history and the song page share it. */
  static async history(repos: Repos, assetId: string) {
    const approved = await repos.submission.loadHistory(assetId);
    const names = await userNames(approved.map((s) => s.submittedBy));
    return approved.map((s, i) => ({
      submissionId: s.id,
      submittedBy: s.submittedBy,
      submittedByName: names[s.submittedBy || ""],
      submittedAt: s.submittedAt,
      approvedAt: s.reviewedAt,
      note: s.note,
      filesChanged: s.filesChanged || [],
      fieldsChanged: i === 0 ? [] : PublishHelper.diffFields(approved[i - 1].payload, s.payload).map((d) => d.key)
    }));
  }
}
