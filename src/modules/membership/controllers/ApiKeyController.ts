import { stationMode } from "../../../shared/auth/station.js";
import { controller, httpGet, httpPost, httpDelete, requestParam } from "inversify-express-utils";
import express from "express";
import crypto from "crypto";
import { MembershipBaseController } from "./MembershipBaseController.js";
import { Permissions } from "../helpers/index.js";
import { ApiKey } from "../models/index.js";
import { credentialScopes } from "../../../shared/auth/credential.js";
import { listAllScopes, parseScopes, scopesWithin, unknownScopes } from "../../../shared/auth/Scopes.js";

@controller("/membership/apiKeys")
export class ApiKeyController extends MembershipBaseController {
  @httpGet("/station")
  public async station(req: express.Request, res: express.Response) {
    return this.actionWrapper(req, res, async au => {
      if (au.apiName !== "B1Station") return this.json({}, 403);
      const key = await this.repos.apiKey.load(au.churchId, au.id);
      if (!stationMode(key?.scopes)) return this.json({}, 403);
      return { id: key.id, name: key.name, mode: stationMode(key.scopes), churchId: au.churchId };
    });
  }

  @httpGet("/stations")
  public async stations(req: express.Request, res: express.Response) {
    return this.actionWrapper(req, res, async au => {
      if (!au.checkAccess(Permissions.settings.edit)) return this.json({}, 403);
      const keys = await this.repos.apiKey.loadAll(au.churchId);
      return keys.filter(k => stationMode(k.scopes)).map(k => ({ id: k.id, name: k.name, mode: stationMode(k.scopes), lastUsedAt: k.lastUsedAt }));
    });
  }

  @httpPost("/stations")
  public async saveStation(req: express.Request, res: express.Response) {
    return this.actionWrapper(req, res, async au => {
      if (!au.checkAccess(Permissions.settings.edit)) return this.json({}, 403);
      // No catalog scope covers what a station can do, so only an unlimited caller may enroll one.
      if (!scopesWithin([], credentialScopes(this.httpContext))) return this.json({ error: "This credential cannot manage stations" }, 403);
      const { id, name, mode } = req.body || {};
      const scopes = "station:" + mode;
      if (!stationMode(scopes) || typeof name !== "string" || !name.trim() || name.length > 60) return this.json({}, 400);
      if (id) {
        const existing = await this.repos.apiKey.load(au.churchId, id);
        if (!stationMode(existing?.scopes)) return this.json({}, 404);
        await this.repos.apiKey.save({ ...existing, name: name.trim(), scopes });
        return { id, mode };
      }
      const prefix = crypto.randomBytes(4).toString("hex");
      const secret = crypto.randomBytes(24).toString("hex");
      const saved = await this.repos.apiKey.save({
        name: name.trim(),
        scopes,
        prefix,
        churchId: au.churchId,
        userId: au.id,
        personId: au.personId,
        hashedKey: crypto.createHash("sha256").update(secret).digest("hex")
      });
      res.setHeader("Cache-Control", "no-store");
      return { id: saved.id, name: saved.name, mode, key: "b1s_" + prefix + "." + secret };
    });
  }

  @httpGet("/scopes")
  public async getScopes(req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.settings.edit)) return this.json({}, 401);
      return { scopes: listAllScopes() };
    });
  }

  @httpGet("/")
  public async getAll(req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.settings.edit)) return this.json({}, 401);
      const keys = await this.repos.apiKey.loadAll(au.churchId);
      return keys.filter(k => !stationMode(k.scopes)).map((k) => this.maskKey(k));
    });
  }

  // Creates an API key. The raw key (`cak_<prefix>.<secret>`) is returned
  // exactly once here and never again — only its SHA-256 hash is stored. The
  // key is bound to the creating user, so it can never exceed their access.
  @httpPost("/")
  public async create(req: express.Request<{}, {}, { name?: string; scopes?: string | string[]; expiresAt?: string }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.settings.edit)) return this.json({}, 401);
      const input = req.body;

      const rawScopes = Array.isArray(input.scopes) ? input.scopes.join(" ") : (input.scopes ?? "");
      const scopes = parseScopes(rawScopes);
      const invalid = unknownScopes(scopes);
      if (invalid.length > 0) return this.json({ error: "Unknown scope(s): " + invalid.join(", ") }, 400);
      if (!scopesWithin(scopes, credentialScopes(this.httpContext))) return this.json({ error: "An API key cannot have more access than the credential creating it" }, 403);

      const prefix = crypto.randomBytes(4).toString("hex");
      const secret = crypto.randomBytes(24).toString("hex");
      const hashedKey = crypto.createHash("sha256").update(secret).digest("hex");

      const key: ApiKey = {
        churchId: au.churchId,
        personId: au.personId,
        userId: au.id,
        name: input.name,
        hashedKey,
        prefix,
        scopes: scopes.join(" "),
        expiresAt: input.expiresAt ? new Date(input.expiresAt) : undefined
      };
      const saved = await this.repos.apiKey.save(key);

      // Reveal the full key only on create — the church must store it now.
      return { ...this.maskKey(saved), key: `cak_${prefix}.${secret}` };
    });
  }

  @httpDelete("/:id")
  public async delete(@requestParam("id") id: string, req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.settings.edit)) return this.json({}, 401);
      await this.repos.apiKey.delete(au.churchId, id);
      return {};
    });
  }

  // Never expose the stored hash.
  private maskKey(key: ApiKey): ApiKey {
    const { hashedKey: _hashedKey, ...rest } = key;
    return rest;
  }
}
