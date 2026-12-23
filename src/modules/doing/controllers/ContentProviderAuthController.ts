import { controller, httpGet, httpPost, httpDelete, requestParam } from "inversify-express-utils";
import express from "express";
import { DoingBaseController } from "./DoingBaseController.js";
import { ContentProviderAuth } from "../models/index.js";
import { Permissions } from "../../../shared/helpers/index.js";
import { TokenHelper, ContentProviderAuthData, ContentProviderConfig } from "@churchapps/content-providers";
import { ProviderAuthHelper } from "../helpers/ProviderAuthHelper.js";
import { CustomProviderResolver } from "../helpers/CustomProviderResolver.js";

@controller("/doing/contentProviderAuths")
export class ContentProviderAuthController extends DoingBaseController {
  // Refresh tokens never leave the server; clients refresh through POST /refresh.
  static redact<T>(data: T): T {
    const strip = <R>(row: R) => (row ? { ...row, refreshToken: undefined } : row);
    return (Array.isArray(data) ? data.map(strip) : strip(data)) as T;
  }

  @httpGet("/ids")
  public async getByIds(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.plans.edit)) return this.json({}, 401);
      const idsString = typeof req.query.ids === "string" ? req.query.ids : req.query.ids ? String(req.query.ids) : "";
      if (!idsString) return this.json({ error: "Missing required parameter: ids" });
      const ids = idsString.split(",");
      return ContentProviderAuthController.redact(await this.repos.contentProviderAuth.loadByIds(au.churchId, ids));
    });
  }

  @httpGet("/ministry/:ministryId")
  public async getByMinistry(@requestParam("ministryId") ministryId: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.plans.edit)) return this.json({}, 401);
      return ContentProviderAuthController.redact(await this.repos.contentProviderAuth.loadByMinistry(au.churchId, ministryId));
    });
  }

  @httpGet("/ministry/:ministryId/:providerId")
  public async getByMinistryAndProvider(
    @requestParam("ministryId") ministryId: string,
    @requestParam("providerId") providerId: string,
      req: express.Request<{}, {}, null>,
      res: express.Response
  ): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.plans.edit)) return this.json({}, 401);
      return ContentProviderAuthController.redact(await this.repos.contentProviderAuth.loadByMinistryAndProvider(au.churchId, ministryId, providerId));
    });
  }

  @httpGet("/church")
  public async getChurchLevel(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.plans.edit)) return this.json({}, 401);
      const failed = new Set((await ProviderAuthHelper.loadFailed(this.repos, au.churchId)).map((a) => a.id));
      const rows = this.repos.contentProviderAuth.convertAllToModel(au.churchId, await this.repos.contentProviderAuth.loadChurchLevel(au.churchId));
      return ContentProviderAuthController.redact(rows.map((row) => ({ ...row, refreshFailed: failed.has(row.id) })));
    });
  }

  @httpGet("/church/:providerId")
  public async getChurchLevelByProvider(@requestParam("providerId") providerId: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.plans.edit)) return this.json({}, 401);
      const data = await this.repos.contentProviderAuth.loadChurchLevelByProvider(au.churchId, providerId);
      return ContentProviderAuthController.redact(this.repos.contentProviderAuth.convertToModel(au.churchId, data));
    });
  }

  @httpPost("/church/:providerId")
  public async saveChurchLevel(@requestParam("providerId") providerId: string, req: express.Request<{}, {}, ContentProviderAuth>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.plans.edit)) return this.json({}, 401);
      if (!req.body?.accessToken) return this.json({ error: "Missing required parameter: accessToken" }, 400);
      const existing = await this.repos.contentProviderAuth.loadChurchLevelByProvider(au.churchId, providerId);
      const record: ContentProviderAuth = {
        id: existing?.id,
        churchId: au.churchId,
        ministryId: null,
        providerId,
        accessToken: req.body.accessToken,
        refreshToken: req.body.refreshToken ?? existing?.refreshToken ?? "",
        tokenType: req.body.tokenType || "Bearer",
        expiresAt: req.body.expiresAt ? new Date(req.body.expiresAt) : undefined,
        scope: req.body.scope || ""
      };
      const saved = await this.repos.contentProviderAuth.save(record);
      await ProviderAuthHelper.markRefresh(au.churchId, saved.id, false);
      return ContentProviderAuthController.redact(this.repos.contentProviderAuth.convertToModel(au.churchId, saved));
    });
  }

  @httpGet("/:id")
  public async get(@requestParam("id") id: string, req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.plans.edit)) return this.json({}, 401);
      const data = await this.repos.contentProviderAuth.load(au.churchId, id);
      return ContentProviderAuthController.redact(this.repos.contentProviderAuth.convertToModel(au.churchId, data));
    });
  }

  @httpGet("/")
  public async getAll(req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.plans.edit)) return this.json({}, 401);
      const data = await this.repos.contentProviderAuth.loadAll(au.churchId);
      return ContentProviderAuthController.redact(this.repos.contentProviderAuth.convertAllToModel(au.churchId, data));
    });
  }

  @httpPost("/")
  public async save(req: express.Request<{}, {}, ContentProviderAuth[]>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.plans.edit)) return this.json({}, 401);
      const promises: Promise<ContentProviderAuth>[] = [];
      req.body.forEach((item) => { item.churchId = au.churchId; promises.push(this.repos.contentProviderAuth.save(item)); });
      const result = await Promise.all(promises);
      for (const saved of result) await ProviderAuthHelper.markRefresh(au.churchId, saved.id, false);
      return ContentProviderAuthController.redact(this.repos.contentProviderAuth.convertAllToModel(au.churchId, result));
    });
  }

  // Runs the PKCE token exchange server-side: the client_secret lives here (setProviderSecret in ProviderAuthHelper)
  // and the token endpoint sends no CORS headers, so the browser can't do this itself.
  @httpPost("/exchange")
  public async exchange(req: express.Request<{}, {}, { ministryId?: string; providerId: string; code: string; codeVerifier: string; redirectUri: string }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.plans.edit)) return this.json({}, 401);
      const { ministryId, providerId, code, codeVerifier, redirectUri } = req.body;
      if (!providerId || !code || !codeVerifier || !redirectUri) return this.json({ error: "Missing required parameters" }, 400);

      const provider = (await CustomProviderResolver.resolveProvider(au.churchId, providerId)) as { exchangeCodeForTokens?: (code: string, codeVerifier: string, redirectUri: string) => Promise<ContentProviderAuthData | null> } | null;
      if (!provider?.exchangeCodeForTokens) return this.json({ error: "Provider does not support code exchange" }, 400);

      const tokens = await provider.exchangeCodeForTokens(code, codeVerifier, redirectUri);
      if (!tokens?.access_token) return this.json({ error: "Failed to exchange code for tokens" }, 400);

      const existing = ministryId
        ? await this.repos.contentProviderAuth.loadByMinistryAndProvider(au.churchId, ministryId, providerId)
        : await this.repos.contentProviderAuth.loadChurchLevelByProvider(au.churchId, providerId);
      const record: ContentProviderAuth = {
        id: existing?.id,
        churchId: au.churchId,
        ministryId: ministryId || null,
        providerId,
        accessToken: tokens.access_token,
        refreshToken: tokens.refresh_token || "",
        tokenType: tokens.token_type || "Bearer",
        expiresAt: new Date((tokens.created_at + tokens.expires_in) * 1000),
        scope: tokens.scope || ""
      };
      const saved = await this.repos.contentProviderAuth.save(record);
      await ProviderAuthHelper.markRefresh(au.churchId, saved.id, false);
      return ContentProviderAuthController.redact(this.repos.contentProviderAuth.convertToModel(au.churchId, saved));
    });
  }

  @httpPost("/refresh")
  public async refresh(req: express.Request<{}, {}, { ministryId?: string; providerId: string }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.plans.edit)) return this.json({}, 401);
      const { ministryId, providerId } = req.body;
      if (!providerId) return this.json({ error: "Missing required parameters" }, 400);
      const authRecord = ministryId
        ? await this.repos.contentProviderAuth.loadByMinistryAndProvider(au.churchId, ministryId, providerId)
        : await this.repos.contentProviderAuth.loadChurchLevelByProvider(au.churchId, providerId);
      if (!authRecord?.accessToken) return this.json({ error: "Not linked" }, 404);
      const now = Math.floor(Date.now() / 1000);
      const expiresAt = authRecord.expiresAt ? Math.floor(authRecord.expiresAt.getTime() / 1000) : now + 3600;
      const auth: ContentProviderAuthData = {
        access_token: authRecord.accessToken,
        refresh_token: authRecord.refreshToken || "",
        token_type: authRecord.tokenType || "Bearer",
        created_at: now,
        expires_in: Math.max(0, expiresAt - now),
        scope: authRecord.scope || ""
      };
      const tokenHelper = new TokenHelper();
      if (tokenHelper.isAuthValid(auth)) return ContentProviderAuthController.redact(this.repos.contentProviderAuth.convertToModel(au.churchId, authRecord));
      const config = (await CustomProviderResolver.resolveProviderConfig(au.churchId, providerId)) as ContentProviderConfig | null;
      if (!config || !auth.refresh_token) return this.json({ error: "Cannot refresh" }, 400);
      const refreshed = await tokenHelper.refreshToken(config, auth);
      if (!refreshed) {
        await ProviderAuthHelper.markRefresh(au.churchId, authRecord.id, true);
        return this.json({ error: "Refresh failed" }, 400);
      }
      authRecord.accessToken = refreshed.access_token;
      authRecord.refreshToken = refreshed.refresh_token;
      authRecord.expiresAt = new Date((refreshed.created_at + refreshed.expires_in) * 1000);
      const saved = await this.repos.contentProviderAuth.save(authRecord);
      await ProviderAuthHelper.markRefresh(au.churchId, saved.id, false);
      return ContentProviderAuthController.redact(this.repos.contentProviderAuth.convertToModel(au.churchId, saved));
    });
  }

  @httpDelete("/:id")
  public async delete(@requestParam("id") id: string, req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.plans.edit)) return this.json({}, 401);
      await this.repos.contentProviderAuth.delete(au.churchId, id);
      return {};
    });
  }
}
