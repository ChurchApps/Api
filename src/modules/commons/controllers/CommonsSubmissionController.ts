import { controller, httpDelete, httpGet, httpPost, httpPut } from "inversify-express-utils";
import type { results } from "inversify-express-utils";
import type { UploadedFile } from "express-fileupload";
import { CommonsMauticHelper } from "../helpers/CommonsMauticHelper.js";
import { CommonsMailHelper } from "../helpers/CommonsMailHelper.js";
import express from "express";
import * as fs from "fs";
import { CommonsBaseController } from "./CommonsBaseController.js";
import { ASSET_TYPES } from "../helpers/AssetTypes.js";
import { ContentLibraryHelper, isServerAdmin, PublishHelper, ReviewerHelper, SubmissionHelper, userNames, fileSpec, isUploadableName, notAcceptedMessage, INLINE_MAX_BYTES, DEFAULT_MAX_FILE_BYTES, type Outcome, type Reviewer } from "../helpers/index.js";
import { Asset, AssetFile, Submission, SubmissionPayload } from "../models/index.js";
import { licenseGrantsFor } from "../helpers/SubmitValidation.js";
import { Environment } from "../../../shared/helpers/index.js";

@controller("/commons/submissions")
export class CommonsSubmissionController extends CommonsBaseController {
  // authz-exempt: au.id required and ownership enforced in own()
  @httpPost("/")
  public async create(req: express.Request<{}, {}, { assetId?: string; assetType?: string; payload?: SubmissionPayload; note?: string }>, res: express.Response): Promise<unknown> {
    return this.actionWrapperAuth(req, res, async (au) => {
      const result = await SubmissionHelper.createDraft(this.repos, au, req.body || {});
      if (result.ok === false) return this.json({ errors: result.errors || [result.error] }, result.status);
      return { submissionId: result.value.submission.id, assetId: result.value.asset.id, status: "draft" };
    });
  }

  @httpGet("/mine")
  public async mine(req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapperAuth(req, res, async (au) => {
      const rows = await this.repos.submission.loadMine(au.id, req.query.status?.toString());
      return rows.map((r) => ({ ...r, isNewAsset: !r.publishedSubmissionId || r.publishedSubmissionId === r.id, isThirdParty: r.publisherUserId !== r.submittedBy && !r.byCoPublisher }));
    });
  }

  // authz-exempt: only the caller's own grants, resolved from au.id
  @httpGet("/licenses")
  public async licenses(req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapperAuth(req, res, async (au) => licenseGrantsFor(au.id, Environment.commonsLicenseGrants || ""));
  }

  // token-gated rather than JWT-gated: the product preview iframe B1Admin embeds carries no session
  @httpGet("/:id/preview")
  public async preview(req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      const id = String(req.params.id);
      if (!ContentLibraryHelper.verifyPreviewToken(id, String(req.query.token || ""))) return this.json({}, 404);
      const sub = await this.repos.submission.loadById(id);
      if (!sub) return this.json({}, 404);
      const asset = await this.repos.asset.loadById(sub.assetId || "");
      return await this.detail(sub, asset, ContentLibraryHelper.requestApiBase(req));
    });
  }

  @httpGet("/:id")
  public async get(req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const { sub, asset, error } = await this.own(au, String(req.params.id));
      if (error) return error;
      return await this.detail(sub, asset, ContentLibraryHelper.requestApiBase(req));
    });
  }

  // authz-exempt: au.id required and ownership enforced in own()
  @httpPut("/:id")
  public async update(req: express.Request<{ id: string }, {}, { payload?: SubmissionPayload; note?: string }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const { sub, asset, error } = await this.own(au, String(req.params.id), "draft");
      if (error) return error;
      const payload = req.body.payload || sub.payload;
      await this.repos.submission.update(sub.id || "", { payload, type: SubmissionHelper.typeOf(payload, asset), note: req.body.note?.slice(0, 500) ?? sub.note });
      await this.repos.submission.touchDraft(sub.id || "");
      // Lists and mails read the asset's name, which a translation starts with its original's title. A published song keeps its own.
      const name = payload?.name?.trim().slice(0, 255);
      if (name && name !== asset.name && !asset.publishedSubmissionId && asset.status === "pending") await this.repos.asset.update(asset.id || "", { name });
      return this.json({}, 204);
    });
  }

  // authz-exempt: au.id required and ownership enforced in own()
  @httpPost("/:id/postUrl")
  public async postUrl(req: express.Request<{ id: string }, {}, { name: string; contentType?: string }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const { sub, asset, error } = await this.own(au, String(req.params.id), "draft");
      if (error) return error;
      const def = ASSET_TYPES[asset.assetType || ""];
      const name = String(req.body.name || "");
      const spec = def && fileSpec(def, name);
      if (!spec || spec.generated || !isUploadableName(def, name)) return this.json({ errors: [notAcceptedMessage(def, name)] }, 400);
      const requested = req.body.contentType || "";
      const contentType = !requested || /html|svg|xml|javascript|ecmascript/i.test(requested) ? ContentLibraryHelper.contentTypeFor(name) : requested;
      return await ContentLibraryHelper.presignedUpload(sub.id || "", name, contentType, spec.maxBytes || DEFAULT_MAX_FILE_BYTES, ContentLibraryHelper.requestApiBase(req));
    });
  }

  // disk-store counterpart of the S3 presigned POST: same multipart form shape, so clients have one upload path
  // authz-exempt: au.id required and ownership enforced in own()
  @httpPost("/:id/upload/:name")
  public async upload(req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const { sub, asset, error } = await this.own(au, String(req.params.id), "draft");
      if (error) return error;
      const file = req.files?.file as UploadedFile | undefined;
      if (!file) return this.json({ errors: ["file is required"] }, 400);
      const buffer: Buffer = file.data?.length ? file.data : fs.readFileSync(file.tempFilePath);
      const result = await SubmissionHelper.storeInline(this.repos, sub, asset, String(req.params.name), file.mimetype, buffer, au.id);
      if (result.ok === false) return this.json({ errors: result.errors || [result.error] }, result.status);
      await this.repos.submission.touchDraft(sub.id || "");
      return result.value;
    });
  }

  // authz-exempt: au.id required and ownership enforced in own()
  @httpPost("/:id/files")
  public async addFile(req: express.Request<{ id: string }, {}, { name: string; sizeBytes?: number; contentHash?: string; action?: string; contentType?: string; base64?: string }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const { sub, asset, error } = await this.own(au, String(req.params.id), "draft");
      if (error) return error;
      const b = req.body;
      let result: Outcome<AssetFile>;
      if (b.base64) {
        const buffer = Buffer.from(b.base64, "base64");
        if (buffer.length > INLINE_MAX_BYTES) return this.json({ errors: ["inline files are limited to 1MB — use postUrl"] }, 400);
        result = await SubmissionHelper.storeInline(this.repos, sub, asset, String(b.name || ""), b.contentType || "", buffer, au.id);
      } else {
        result = await SubmissionHelper.recordFile(this.repos, sub, asset, { name: String(b.name || ""), sizeBytes: Number(b.sizeBytes) || undefined, contentHash: b.contentHash, action: b.action }, au.id);
      }
      if (result.ok === false) return this.json({ errors: result.errors || [result.error] }, result.status);
      await this.repos.submission.touchDraft(sub.id || "");
      return result.value;
    });
  }

  // authz-exempt: au.id required and ownership enforced in own()
  @httpDelete("/:id/files/:name")
  public async removeFile(req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const { sub, asset, error } = await this.own(au, String(req.params.id), "draft");
      if (error) return error;
      await SubmissionHelper.removeFile(this.repos, sub, asset, String(req.params.name));
      await this.repos.submission.touchDraft(sub.id || "");
      return this.json({}, 204);
    });
  }

  // authz-exempt: au.id required and ownership enforced in own()
  @httpPost("/:id/submit")
  public async submit(req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const { sub, asset, error } = await this.own(au, String(req.params.id), "draft");
      if (error) return error;
      // the reviewer bypass is for a reviewer's own edit, not a contributor's draft a reviewer happens to submit
      const result = await SubmissionHelper.submit(this.repos, sub, asset, { byReviewer: sub.submittedBy === au.id && (ReviewerHelper.canReview(au) || (!au.churchId && await isServerAdmin(au.id))) });
      if (result.ok === false) {
        const errors = result.errors || [result.error];
        return this.json({ errors }, result.status);
      }
      if (sub.type === "new") {
        void CommonsMauticHelper.tagUser(au.id, "wc-song-submitted");
        void CommonsMauticHelper.afterSubmit(this.repos, au.id);
        void CommonsMailHelper.notifySubmittedInternal(asset?.name || "Untitled");
      }
      return result.value;
    });
  }

  // authz-exempt: au.id required and ownership enforced in own()
  @httpPost("/:id/withdraw")
  public async withdraw(req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const { sub, error } = await this.own(au, String(req.params.id), "pending");
      if (error) return error;
      await this.repos.submission.update(sub.id || "", { status: "draft" });
      await this.repos.submission.touchDraft(sub.id || "");
      return { status: "draft" };
    });
  }

  // authz-exempt: au.id required and ownership enforced in own()
  @httpDelete("/:id")
  public async delete(req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const { sub, asset, error } = await this.own(au, String(req.params.id), "draft");
      if (error) return error;
      await PublishHelper.discardProposed(this.repos, sub, asset, true);
      return this.json({}, 204);
    });
  }

  private async own(au: Reviewer, id: string, status?: string): Promise<{ sub: Submission; asset: Asset; error?: results.JsonResult }> {
    if (!au.id) return { sub: null, asset: null, error: this.json({ errors: ["Sign in required"] }, 401) };
    const sub = await this.repos.submission.loadById(id);
    if (!sub) return { sub: null, asset: null, error: this.json({}, 404) };
    if (sub.submittedBy !== au.id && !ReviewerHelper.canReview(au)) return { sub, asset: null, error: this.json({}, 404) };
    if (status && sub.status !== status) return { sub, asset: null, error: this.json({ errors: [`submission is ${sub.status}, not ${status}`] }, 400) };
    const asset = await this.repos.asset.loadById(sub.assetId || "");
    if (!asset) return { sub, asset: null, error: this.json({}, 404) };
    return { sub, asset };
  }

  private async detail(sub: Submission, asset: Asset | undefined, apiBase: string) {
    const files = await this.repos.assetFile.loadBySubmission(sub.id || "");
    const withUrls: (AssetFile & { url?: string })[] = [];
    for (const f of files) withUrls.push({ ...f, url: f.action === "remove" ? undefined : await ContentLibraryHelper.signedPendingUrl(sub.id || "", f.name || "", apiBase) });
    const liveFiles = asset ? await this.repos.assetFile.loadLive(asset.id || "") : [];
    const publisherIds = asset ? await this.repos.asset.loadPublisherIds(asset) : [];
    const names = await userNames([sub.submittedBy, ...publisherIds]);
    return {
      ...sub,
      submittedByName: names[sub.submittedBy || ""],
      assetType: asset?.assetType,
      assetName: asset?.name,
      assetStatus: asset?.status,
      isNewAsset: !asset?.publishedSubmissionId,
      isThirdParty: !!asset && !publisherIds.includes(sub.submittedBy || ""),
      files: withUrls,
      live: asset ? { ...asset, publisherName: publisherIds.map((id) => names[id]).join(", "), fileUrls: ContentLibraryHelper.fileUrls(asset, liveFiles), files: liveFiles, payload: await PublishHelper.editablePayload(this.repos, asset) } : null
    };
  }
}
