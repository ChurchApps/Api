import { controller, httpDelete, httpGet, httpPost } from "inversify-express-utils";
import express from "express";
import { CommonsBaseController } from "./CommonsBaseController.js";
import { ChordProHelper, ContentLibraryHelper, DuplicateHelper, isServerAdmin, PublishHelper, recordAssetDownload, ReviewerHelper, SubmissionHelper } from "../helpers/index.js";
// imported by path, not through the barrel: pure, and the shim tests mock the barrel
import { SongPackageHelper, SongDetail, SongSummary } from "../helpers/SongPackageHelper.js";
import { RightsHelper } from "../helpers/RightsHelper.js";
import { NO_COMMUNITY_EDITS_MESSAGE } from "../helpers/SubmitValidation.js";
import { Repos } from "../repositories/index.js";
import { SongView } from "../models/index.js";

const MAX_QUERY = 100;

interface UploadedFile { name: string; contentType: string; base64: string; }
interface LegacySongSubmission {
  title?: string;
  writer?: string;
  year?: number;
  songKey?: string;
  bpm?: number;
  timeSignature?: string;
  themes?: string;
  language?: string;
  scripture?: string;
  chordPro?: string;
  license?: string;
  proAnswer?: string;
  certified?: boolean;
  recordingOwned?: boolean;
  demoOwned?: boolean;
  files?: { demoAudio?: UploadedFile; sheetPdf?: UploadedFile; stemsZip?: UploadedFile };
}

// Read side stays a thin projection over assets ⋈ songs ⋈ authors so the WorshipCommons site
// keeps its vocabulary. The write endpoints below are shims onto submissions for the site
// version that predates the submissions cutover; delete them once that site no longer calls them.
@controller("/commons/songs")
export class CommonsSongController extends CommonsBaseController {
  @httpGet("/")
  public async getAll(req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      const str = (k: string) => String(req.query?.[k] || "").trim().slice(0, MAX_QUERY) || undefined;
      const rows = await this.withUrls(await this.repos.song.loadPublishedSummaries({ sundayReady: req.query?.sundayReady === "true", confidence: str("confidence"), language: str("language"), q: str("q") }));
      res.set("Cache-Control", "public, max-age=60"); // the same list for everyone, signed in or not
      return rows.map((row) => SongPackageHelper.listRow(row));
    });
  }

  @httpGet("/lyric-index")
  public async lyricIndex(req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      const rows = await this.repos.song.lyricIndex();
      res.set("Cache-Control", "public, max-age=300");
      return rows;
    });
  }

  // public: a writer about to submit deserves to know the song is already here, before signing in
  @httpGet("/similar")
  public async similar(req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      const query = { title: String(req.query.title || ""), writer: String(req.query.writer || ""), firstLine: String(req.query.firstLine || "") };
      if (!query.title.trim() && !query.firstLine.trim()) return [];
      return DuplicateHelper.matches(query, await this.repos.song.loadPublishedForDuplicates());
    });
  }

  @httpGet("/mine")
  public async mine(req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapperAuth(req, res, async (au) => {
      return await this.withUrls(await this.repos.song.loadBySubmitter(au.id));
    });
  }

  // shim: the saved library is now GET /commons/assets/saved
  @httpGet("/library")
  public async library(req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapperAuth(req, res, async (au) => {
      return await this.withUrls(await this.repos.song.loadSaved(au.id));
    });
  }

  // shim: PUT /commons/assets/:id/saved — authz-exempt, keyed by au.id
  @httpPost("/:id/library")
  public async addToLibrary(req: express.Request, res: express.Response): Promise<unknown> {
    return this.setSaved(req, res, true);
  }

  // shim: PUT /commons/assets/:id/saved — authz-exempt, keyed by au.id
  @httpDelete("/:id/library")
  public async removeFromLibrary(req: express.Request, res: express.Response): Promise<unknown> {
    return this.setSaved(req, res, false);
  }

  // shim: a transcription is a submission carrying one tune.abc file
  // authz-exempt: au.id required; rows are created for the caller only
  @httpPost("/:id/abc")
  public async submitAbc(req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapperAuth(req, res, async (au) => {
      const asset = await this.repos.asset.loadPublished(String(req.params.id));
      if (!asset || asset.assetType !== "song") return this.json({}, 404);
      // refuse before a draft exists; SubmissionHelper.submit holds the same line for the edit path
      const byReviewer = ReviewerHelper.canReview(au) || (!au.churchId && await isServerAdmin(au.id));
      if (!RightsHelper.acceptsProposals(asset.license) && !byReviewer && !(await this.repos.asset.isPublisher(asset, au.id))) return this.json({ errors: [NO_COMMUNITY_EDITS_MESSAGE] }, 403);
      const abc = typeof req.body?.abc === "string" ? req.body.abc.trim() : "";
      if (!abc || abc.length > 100000) return this.json({ errors: ["abc text is required (max 100KB)"] }, 400);
      const payload = { ...(await this.editable(asset.id || "")), type: "additionalFile" };
      const draft = await SubmissionHelper.createDraft(this.repos, au, { assetId: asset.id, payload, note: "ABC transcription of the tune" });
      if (draft.ok === false) return this.json({ errors: draft.errors || [draft.error] }, draft.status);
      const stored = await SubmissionHelper.storeInline(this.repos, draft.value.submission, asset, "tune.abc", "text/plain; charset=utf-8", Buffer.from(abc), au.id);
      if (stored.ok === false) return this.json({ errors: stored.errors || [stored.error] }, stored.status);
      const result = await SubmissionHelper.submit(this.repos, draft.value.submission, asset, { byReviewer });
      if (result.ok === false) {
        const errors = result.errors || [result.error];
        return this.json({ errors }, result.status);
      }
      return { id: draft.value.submission.id, status: "pending" };
    });
  }

  @httpGet("/:id")
  public async get(req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      const song = await this.repos.song.loadById(String(req.params.id));
      if (!song || song.status !== "published") return this.json({}, 404);
      return await this.detail(song);
    });
  }

  // The single fetch the song page needs. actionWrapper tolerates anonymous callers.
  @httpGet("/:id/page")
  public async page(req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (_au) => {
      const row = await this.repos.song.loadById(String(req.params.id));
      if (!row || row.status !== "published") return this.json({}, 404);
      const song = await this.detail(row);
      const family = await this.withUrls(SongPackageHelper.family(row, await this.repos.song.loadFamily(row.parentSongId || row.id || "")));
      const familyIds = new Set(family.map((f) => f.id || ""));
      // ponytail: scores every published song of the language in memory (a few hundred rows); index it when the catalog grows past ~10k
      const candidates = (await this.repos.song.loadPublishedSummaries({ language: row.language })).map((c) => SongPackageHelper.summary(c, {}));
      const picked = SongPackageHelper.similar(row, candidates, familyIds);
      const withUrls = await this.withUrls(picked);
      const similar = withUrls.map((s, i) => ({ ...s, reason: picked[i].reason }));
      return {
        song,
        history: await PublishHelper.history(this.repos, song.id || ""),
        family,
        similar
      };
    });
  }

  @httpGet("/:id/chordpro")
  public async chordpro(req: express.Request, res: express.Response): Promise<unknown> {
    return this.download(req, res, "cho", ChordProHelper.toCho);
  }

  @httpGet("/:id/lyrics")
  public async lyrics(req: express.Request, res: express.Response): Promise<unknown> {
    return this.download(req, res, "txt", ChordProHelper.toLyrics);
  }

  // shim: the one-shot upload becomes draft → inline files → submit
  // authz-exempt: au.id required; rows are created for the caller only
  @httpPost("/")
  public async submit(req: express.Request<{}, {}, LegacySongSubmission>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.id) return this.json({ errors: ["Sign in to share a song"] }, 401);
      const body = req.body;
      if (!body.title || !body.chordPro || !body.certified) return this.json({ errors: ["title, chordPro and certification are required"] }, 400);
      const payload = {
        name: body.title,
        tags: body.themes,
        language: body.language || "English",
        license: body.license || "WC", // validated against ASSET_TYPES.song.licenses on submit; unknown codes are a 400
        detail: {
          writer: body.writer,
          year: body.year,
          songKey: body.songKey,
          bpm: body.bpm,
          timeSignature: body.timeSignature || "4/4",
          scripture: body.scripture,
          chordPro: body.chordPro,
          proAnswer: body.proAnswer,
          certified: true,
          recordingOwned: !!(body.recordingOwned || body.demoOwned)
        }
      };
      const draft = await SubmissionHelper.createDraft(this.repos, au, { assetType: "song", payload });
      if (draft.ok === false) return this.json({ errors: draft.errors || [draft.error] }, draft.status);
      const { submission, asset } = draft.value;
      const uploads: [string, UploadedFile | undefined, string][] = [["demoAudio", body.files?.demoAudio, "mp3"], ["sheetPdf", body.files?.sheetPdf, "pdf"], ["stemsZip", body.files?.stemsZip, "zip"]];
      for (const [field, file, defaultExt] of uploads) {
        if (!file?.base64) continue;
        const ext = (file.name?.includes(".") ? file.name.split(".").pop() || "" : "").toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 5) || defaultExt;
        const stored = await SubmissionHelper.storeInline(this.repos, submission, asset, `${field}.${ext}`, file.contentType, Buffer.from(file.base64, "base64"), au.id);
        if (stored.ok === false) {
          await PublishHelper.discardProposed(this.repos, submission, asset, true);
          return this.json({ errors: stored.errors || [stored.error] }, stored.status);
        }
      }
      const result = await SubmissionHelper.submit(this.repos, submission, asset);
      if (result.ok === false) {
        await PublishHelper.discardProposed(this.repos, submission, asset, true);
        const errors = result.errors || [result.error];
        return this.json({ errors }, result.status);
      }
      return { id: asset.id, submissionId: submission.id, title: asset.name, status: "pending" };
    });
  }

  private setSaved(req: express.Request, res: express.Response, saved: boolean) {
    return this.actionWrapperAuth(req, res, async (au) => {
      const asset = await this.repos.asset.loadPublished(String(req.params.id));
      if (!asset || asset.assetType !== "song") return this.json({}, 404);
      await this.repos.rating.setSaved(asset.id || "", au.id, saved);
      return { inLibrary: saved };
    });
  }

  private async editable(assetId: string) {
    const s = await this.repos.song.loadById(assetId);
    // licenseVersion carried, or submit stamps a default over the song's own (a writer grant's "permissions")
    return {
      name: s?.title,
      tags: s?.themes,
      language: s?.language,
      license: s?.license,
      licenseVersion: s?.licenseVersion,
      detail: { writer: s?.writer, year: s?.year, songKey: s?.songKey, bpm: s?.bpm, timeSignature: s?.timeSignature, scripture: s?.scripture, chordPro: s?.chordPro, certified: true }
    };
  }

  // one files query for the whole list; has* flags and fileUrls come from it. qualityScore is reviewer-only and never leaves here.
  private async withUrls(songs: SongView[]): Promise<SongSummary[]> {
    const files = await this.repos.assetFile.loadLiveMany(songs.map((s) => s.id || ""));
    return songs.map((s) => SongPackageHelper.summary(s, ContentLibraryHelper.fileUrls({ assetType: "song", id: s.id }, files[s.id || ""] || [], s.portraitKey)));
  }

  private async detail(song: SongView): Promise<SongDetail> {
    const asset = { assetType: "song", id: song.id };
    const files = await this.repos.assetFile.loadLive(song.id || "");
    const readText = async (name: string) => (await ContentLibraryHelper.readKey(ContentLibraryHelper.fileKey(asset, files, name)))?.buffer.toString("utf8") ?? null;
    return await SongPackageHelper.detail(song, ContentLibraryHelper.fileUrls(asset, files, song.portraitKey), { readText });
  }

  private async download(req: express.Request, res: express.Response, ext: string, convert: (song: SongView) => string): Promise<unknown> {
    const repos = await this.getRepos<Repos>();
    const song = await repos.song.loadById(String(req.params.id));
    if (!song || song.status !== "published") {
      res.status(404).json({});
      return;
    }
    await recordAssetDownload(repos.asset, { id: song.id, downloadCount: song.downloadCount }, req);
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${ChordProHelper.slug(song.title)}.${ext}"`);
    res.send(convert(song));
  }
}
