import { controller, httpGet, httpPost, httpDelete, requestParam } from "inversify-express-utils";
import express from "express";
import { createHash } from "node:crypto";
import type { AuthenticatedUser } from "@churchapps/apihelper";
import {
  MAX_BLOCK_DEPTH,
  MAX_TOTAL_BLOCKS,
  SCREEN_REGISTRY,
  TABLE_REGISTRY,
  mergeCustomizationManifests,
  summarizeManifestImpact,
  validateCustomizationManifest,
  type ActionBlock,
  type CustomizationManifest,
  type EntityType,
  type ValidationIssue
} from "@churchapps/customizations";
import { MembershipBaseController } from "./MembershipBaseController.js";
import { Permissions } from "../helpers/index.js";
import { ChurchCustomization } from "../models/index.js";
import { CustomFieldPermissionHelper as Perm } from "../helpers/CustomFieldPermissionHelper.js";
import type { ActivePack } from "../repositories/CustomFieldRepo.js";
import { WebhookDispatcher } from "../../../shared/webhooks/WebhookDispatcher.js";
import { isMissingTable, retryOnDuplicate, withMembershipTransaction } from "../db/transaction.js";
import { ENTITY_ID_PATTERN } from "../helpers/CustomFieldHelper.js";

interface ManifestBody {
  manifest?: unknown;
  manifestJson?: string;
  packId?: string;
  name?: string;
  sort?: number;
}

interface ParsedManifest {
  manifest?: CustomizationManifest;
  manifestJson?: string;
  error?: ValidationIssue;
}

const PACK_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
const MAX_MANIFEST_LENGTH = 1_000_000;
const WEBHOOK_EVENT = "customization.action";
const HISTORY_PAGE = 50;
const HISTORY_MAX = 100;

/** A triggerWebhook action, the record type its screen or table shows, and every permission on it and its containers. */
export interface WebhookActionRef {
  action: ActionBlock;
  entityType: EntityType | null;
  permissions: string[];
}

const EMPTY_ACTIVE = { packs: [] as unknown[], merged: { packIds: [] as string[], allowedHosts: [] as string[], objects: {}, screens: {}, tables: {} } };

// Versioned customization manifests (packs). Managing them needs Settings Edit; /active is for every signed-in
// user, since B1Admin renders screens from it. Publishing keeps customFields in step without touching values.
@controller("/membership/customizations")
export class CustomizationController extends MembershipBaseController {

  private static parseManifest(body: ManifestBody | undefined): ParsedManifest {
    const fail = (message: string): ParsedManifest => ({ error: { path: "$", message, severity: "error" } });
    if (body?.manifest !== undefined && body.manifest !== null) {
      if (typeof body.manifest !== "object" || Array.isArray(body.manifest)) return fail("manifest must be a JSON object");
      const manifestJson = JSON.stringify(body.manifest, null, 2);
      if (manifestJson.length > MAX_MANIFEST_LENGTH) return fail(`Manifest is larger than ${MAX_MANIFEST_LENGTH} characters`);
      return { manifest: body.manifest as CustomizationManifest, manifestJson };
    }
    if (typeof body?.manifestJson === "string") {
      if (body.manifestJson.length > MAX_MANIFEST_LENGTH) return fail(`Manifest is larger than ${MAX_MANIFEST_LENGTH} characters`);
      try {
        const parsed = JSON.parse(body.manifestJson);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return fail("Manifest must be a JSON object");
        return { manifest: parsed, manifestJson: body.manifestJson };
      } catch (e) {
        return fail(`Invalid JSON: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    return fail("Send the manifest as { manifest } (an object) or { manifestJson } (a string)");
  }

  private static parseStored(json: string | undefined): CustomizationManifest | null {
    try {
      const parsed = json ? JSON.parse(json) : null;
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  private static adminRow(row: ChurchCustomization) {
    return {
      id: row.id,
      packId: row.packId,
      name: row.name,
      version: Number(row.version),
      enabled: row.enabled !== false && row.enabled !== null,
      sort: Number(row.sort ?? 0),
      status: row.status,
      manifestJson: row.manifestJson,
      updatedAt: row.updatedAt ?? null,
      updatedBy: row.updatedBy ?? null
    };
  }

  private async activePacks(churchId: string): Promise<(ActivePack & { row: ChurchCustomization })[]> {
    const rows = await this.repos.churchCustomization.loadActivePublished(churchId);
    return rows
      .map((row) => ({ row, packId: row.packId, manifest: CustomizationController.parseStored(row.manifestJson) }))
      .filter((p) => !!p.manifest);
  }

  private async syncFields(churchId: string) {
    return this.repos.customField.syncActivePacks(churchId, await this.activePacks(churchId));
  }

  private static impact(manifest: CustomizationManifest, previous: CustomizationManifest | null) {
    try {
      return summarizeManifestImpact(manifest, previous);
    } catch {
      return null;
    }
  }

  // B1Admin reads this on every page load: a weak ETag lets an unchanged customization come back as a bodiless 304.
  @httpGet("/active")
  public async getActive(req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.churchId) return this.json({}, 401);
      let body: unknown;
      try {
        const packs = await this.activePacks(au.churchId);
        body = {
          packs: packs.map((p) => ({
            id: p.row.id,
            packId: p.packId,
            name: p.row.name,
            version: Number(p.row.version),
            sort: Number(p.row.sort ?? 0),
            enabled: true,
            status: p.row.status,
            updatedAt: p.row.updatedAt ?? null,
            manifest: p.manifest
          })),
          merged: mergeCustomizationManifests(packs.map((p) => p.manifest))
        };
      } catch (e) {
        // Code deployed before its migration ran: no customizations yet, rather than a broken admin.
        if (!isMissingTable(e)) throw e;
        body = EMPTY_ACTIVE;
      }
      const etag = `W/"${createHash("sha1").update(JSON.stringify(body)).digest("base64url")}"`;
      res.setHeader("ETag", etag);
      res.setHeader("Cache-Control", "private, no-cache");
      const ifNoneMatch = req.headers?.["if-none-match"];
      if (typeof ifNoneMatch === "string" && ifNoneMatch.split(",").map((t) => t.trim()).includes(etag)) {
        res.status(304).end();
        return undefined;
      }
      return body;
    });
  }

  @httpGet("/")
  public async getAll(req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.settings.edit)) return this.json({}, 401);
      return (await this.repos.churchCustomization.loadLatestPerPack(au.churchId)).map(CustomizationController.adminRow);
    });
  }

  @httpGet("/:packId/history")
  public async getHistory(@requestParam("packId") packId: string, req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.settings.edit)) return this.json({}, 401);
      const limit = Number(req.query?.limit ?? HISTORY_PAGE);
      const offset = Number(req.query?.offset ?? 0);
      if (!Number.isInteger(limit) || limit < 1) return this.json({ error: "limit must be a positive whole number" }, 400);
      if (!Number.isInteger(offset) || offset < 0) return this.json({ error: "offset must be a whole number" }, 400);
      return (await this.repos.churchCustomization.loadHistory(au.churchId, packId, Math.min(limit, HISTORY_MAX), offset)).map(CustomizationController.adminRow);
    });
  }

  @httpPost("/validate")
  public async validate(req: express.Request<{}, {}, ManifestBody>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.settings.edit)) return this.json({}, 401);
      const parsed = CustomizationController.parseManifest(req.body);
      if (parsed.error) return { valid: false, errors: [parsed.error], warnings: [], impact: null };
      const result = validateCustomizationManifest(parsed.manifest);
      const packId = typeof req.body?.packId === "string" && req.body.packId ? req.body.packId : parsed.manifest.id;
      const previous = typeof packId === "string" && packId ? await this.repos.churchCustomization.loadLatest(au.churchId, packId) : null;
      const impact = CustomizationController.impact(parsed.manifest, CustomizationController.parseStored(previous?.manifestJson));
      return { valid: result.valid, errors: result.errors, warnings: result.warnings, impact };
    });
  }

  @httpPost("/publish")
  public async publish(req: express.Request<{}, {}, ManifestBody>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.settings.edit)) return this.json({}, 401);
      const parsed = CustomizationController.parseManifest(req.body);
      if (parsed.error) return this.json({ valid: false, errors: [parsed.error], warnings: [] }, 400);
      const result = validateCustomizationManifest(parsed.manifest);
      if (!result.valid) return this.json({ valid: false, errors: result.errors, warnings: result.warnings }, 400);

      const manifest = parsed.manifest;
      const packId = typeof req.body?.packId === "string" && req.body.packId ? req.body.packId : manifest.id;
      if (!PACK_ID_PATTERN.test(packId) || packId.length > 100) {
        return this.json({ valid: false, errors: [{ path: "packId", message: "must be lowercase letters, digits and dashes (at most 100)", severity: "error" }], warnings: result.warnings }, 400);
      }
      const name = typeof req.body?.name === "string" && req.body.name.trim() ? req.body.name.trim() : manifest.name;
      const sort = req.body?.sort;
      if (sort !== undefined && sort !== null && !Number.isInteger(sort)) return this.json({ valid: false, errors: [{ path: "sort", message: "must be a whole number", severity: "error" }], warnings: result.warnings }, 400);

      // One transaction for the new version and its field sync; a concurrent publish of the same pack that took
      // this version number first (unique churchId+packId+version) is retried with the next one.
      const { row, impact, fieldSync } = await retryOnDuplicate(() => withMembershipTransaction(async () => {
        const previous = await this.repos.churchCustomization.loadLatest(au.churchId, packId);
        const impactSummary = CustomizationController.impact(manifest, CustomizationController.parseStored(previous?.manifestJson));
        const published = await this.repos.churchCustomization.publish(au.churchId, packId, name, parsed.manifestJson, au.id, sort ?? undefined);
        return { row: published, impact: impactSummary, fieldSync: await this.syncFields(au.churchId) };
      }));
      return { customization: CustomizationController.adminRow(row), impact, warnings: result.warnings, fieldSync };
    });
  }

  @httpPost("/reorder")
  public async reorder(req: express.Request<{}, {}, { packIds?: string[] }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.settings.edit)) return this.json({}, 401);
      const packIds = req.body?.packIds;
      if (!Array.isArray(packIds) || packIds.some((p) => typeof p !== "string")) return this.json({ error: "packIds must be an array of pack ids" }, 400);
      // Order decides which pack's definition of a shared field wins.
      await withMembershipTransaction(async () => {
        await this.repos.churchCustomization.reorder(au.churchId, packIds);
        await this.syncFields(au.churchId);
      });
      return { ok: true };
    });
  }

  // A customization button posts here. Only an action an active pack really defines can fire, on the record type
  // its screen or table shows, for a caller holding every permission on the action and the blocks around it.
  // The label sent to the webhook is the manifest's, never the client's.
  @httpPost("/trigger-webhook")
  public async triggerWebhook(req: express.Request<{}, {}, { webhookKey?: string; entityType?: string; entityId?: string; packId?: string }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.churchId) return this.json({}, 401);
      const { webhookKey, entityType, entityId, packId } = req.body || {};
      if (!webhookKey || typeof webhookKey !== "string") return this.json({ error: "webhookKey is required" }, 400);
      if (!Perm.isEntityType(entityType)) return this.json({ error: "entityType must be one of the known object types" }, 400);
      if (typeof entityId !== "string" || !ENTITY_ID_PATTERN.test(entityId)) return this.json({ error: "entityId is required" }, 400);
      if (!Perm.canViewEntity(au, entityType)) return this.json({}, 401);

      const packs = (await this.activePacks(au.churchId)).filter((p) => !packId || p.packId === packId);
      const actions = packs.flatMap((p) => CustomizationController.webhookActions(p.manifest).map((ref) => ({ packId: p.packId, ...ref })))
        .filter((a) => a.action.webhookKey === webhookKey);
      if (actions.length === 0) return this.json({ error: "No active customization uses this webhook" }, 403);
      const onEntity = actions.filter((a) => a.entityType === entityType);
      if (onEntity.length === 0) return this.json({ error: `This webhook isn't on a ${entityType} screen` }, 403);
      const allowed = onEntity.find((a) => Perm.hasAll(au, a.permissions));
      if (!allowed) return this.json({}, 401);

      if (entityType === "person" && !(await this.repos.person.load(au.churchId, entityId))) return this.json({}, 404);

      const hooks = await this.repos.webhook.loadActiveByChurch(au.churchId);
      const hook = hooks.find((h) => CustomizationController.webhookMatches(h, webhookKey));
      if (!hook) return this.json({ error: `No active webhook "${webhookKey}" is configured in Settings` }, 404);

      const deliveryId = await WebhookDispatcher.deliverTo(au.churchId, hook, WEBHOOK_EVENT, {
        churchId: au.churchId,
        webhookKey,
        packId: allowed.packId,
        actionLabel: typeof allowed.action.label === "string" ? allowed.action.label : null,
        entityType,
        entityId,
        ...(entityType === "person" ? { personId: entityId } : {}),
        triggeredBy: CustomizationController.triggeredBy(au)
      });
      return { ok: true, deliveryId };
    });
  }

  @httpPost("/:packId/toggle")
  public async toggle(@requestParam("packId") packId: string, req: express.Request<{ packId: string }, {}, { enabled?: boolean }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.settings.edit)) return this.json({}, 401);
      if (typeof req.body?.enabled !== "boolean") return this.json({ error: "enabled must be true or false" }, 400);
      // Disabling archives fields only this pack defined; enabling restores them. Values are never touched.
      const row = await withMembershipTransaction(async () => {
        const updated = await this.repos.churchCustomization.setEnabled(au.churchId, packId, req.body.enabled);
        if (updated) await this.syncFields(au.churchId);
        return updated;
      });
      if (!row) return this.json({}, 404);
      return CustomizationController.adminRow(row);
    });
  }

  @httpPost("/:packId/rollback/:version")
  public async rollback(@requestParam("packId") packId: string, @requestParam("version") version: string, req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.settings.edit)) return this.json({}, 401);
      const v = Number(version);
      if (!Number.isInteger(v) || v < 1) return this.json({ error: "version must be a positive whole number" }, 400);
      const target = await this.repos.churchCustomization.loadVersion(au.churchId, packId, v);
      if (!target) return this.json({}, 404);
      const manifest = CustomizationController.parseStored(target.manifestJson);
      const result = validateCustomizationManifest(manifest);
      if (!result.valid) return this.json({ valid: false, errors: result.errors, warnings: result.warnings }, 400);
      const row = await retryOnDuplicate(() => withMembershipTransaction(async () => {
        const published = await this.repos.churchCustomization.publish(au.churchId, packId, target.name, target.manifestJson, au.id);
        await this.syncFields(au.churchId);
        return published;
      }));
      return CustomizationController.adminRow(row);
    });
  }

  @httpDelete("/:packId")
  public async deletePack(@requestParam("packId") packId: string, req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.settings.edit)) return this.json({}, 401);
      const latest = await this.repos.churchCustomization.loadLatest(au.churchId, packId);
      if (!latest) return this.json({}, 404);
      await withMembershipTransaction(async () => {
        await this.repos.churchCustomization.deletePack(au.churchId, packId);
        await this.repos.customField.archivePackFields(au.churchId, packId, await this.activePacks(au.churchId));
      });
      return {};
    });
  }

  /**
   * Every triggerWebhook action in a manifest (screen slots incl. modals, custom views, table row actions), with
   * the entity type of its screen or table and the union of `permissions` on the action and every block, custom
   * view and modal-opening action that contains it: B1Admin hides the button unless all of them pass.
   */
  public static webhookActions(manifest: CustomizationManifest | null): WebhookActionRef[] {
    const found: WebhookActionRef[] = [];
    if (!manifest) return found;
    const seen = { count: 0 };
    const perms = (b: unknown): string[] => {
      const p = (b as { permissions?: unknown })?.permissions;
      return Array.isArray(p) ? p.filter((x): x is string => typeof x === "string") : [];
    };
    const walk = (blocks: unknown, entityType: EntityType | null, inherited: string[], depth: number) => {
      if (!Array.isArray(blocks) || depth > MAX_BLOCK_DEPTH) return;
      for (const b of blocks) {
        if (!b || typeof b !== "object") continue;
        if (++seen.count > MAX_TOTAL_BLOCKS) return;
        const block = b as ActionBlock & Record<string, unknown>;
        const effective = [...new Set([...inherited, ...perms(block)])];
        if (block.type === "action" && block.action === "triggerWebhook" && typeof block.webhookKey === "string") {
          found.push({ action: block, entityType, permissions: effective });
        }
        for (const key of ["children", "items", "actions", "fields"]) {
          if (Array.isArray(block[key])) walk(block[key], entityType, effective, depth + 1);
        }
        const modal = block.modal;
        if (modal && typeof modal === "object" && Array.isArray(modal.blocks)) walk(modal.blocks, entityType, [...new Set([...effective, ...perms(modal)])], depth + 1);
      }
    };
    for (const [screenId, screen] of Object.entries(manifest.screens || {})) {
      const entityType = Object.prototype.hasOwnProperty.call(SCREEN_REGISTRY, screenId) ? SCREEN_REGISTRY[screenId].entityType : null;
      for (const blocks of Object.values(screen?.slots || {})) walk(blocks, entityType, [], 1);
      for (const view of screen?.customViews || []) walk(view?.blocks, entityType, perms(view), 1);
    }
    for (const [tableId, table] of Object.entries(manifest.tables || {})) {
      walk(table?.rowActions, Object.prototype.hasOwnProperty.call(TABLE_REGISTRY, tableId) ? TABLE_REGISTRY[tableId].entityType : null, [], 1);
    }
    return found;
  }

  /** A manifest names a webhook by id or by its name (case-insensitive; spaces, dashes and underscores alike). */
  public static webhookMatches(hook: { id?: string; name?: string }, key: string): boolean {
    if (hook.id === key) return true;
    const norm = (s: string) => s.trim().toLowerCase().replace(/[\s_-]+/g, "-");
    return !!hook.name && norm(hook.name) === norm(key);
  }

  private static triggeredBy(au: AuthenticatedUser) {
    return { userId: au.id, personId: au.personId, name: [au.firstName, au.lastName].filter(Boolean).join(" ") };
  }
}
