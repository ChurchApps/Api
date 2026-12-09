import { controller, httpGet, httpPost, requestParam } from "inversify-express-utils";
import express from "express";
import crypto from "crypto";
import { DoingBaseController } from "./DoingBaseController.js";
import { Permissions } from "../../../shared/helpers/index.js";
import { getMessagingModuleGateway } from "../../../shared/modules/index.js";
import { ScreenGroup } from "../models/index.js";
import { ScreenManifestHelper } from "../helpers/ScreenManifestHelper.js";
import { ScreenScheduleHelper } from "../helpers/ScreenScheduleHelper.js";
import { ScreenDevice } from "./types.js";

const SCREEN_CONTENT_TYPE = "freeplayScreen";

@controller("/doing/screens")
export class ScreenController extends DoingBaseController {
  private async loadDevice(deviceId: string, req: express.Request): Promise<ScreenDevice | null> {
    const provided = req.header("x-device-secret");
    if (!provided) return null;
    const device: ScreenDevice | null = await getMessagingModuleGateway().loadDeviceByDeviceId(deviceId);
    if (!device?.secret || !device.churchId) return null;
    const expected = Buffer.from(device.secret);
    const actual = Buffer.from(provided);
    return expected.length === actual.length && crypto.timingSafeEqual(expected, actual) ? device : null;
  }

  @httpGet("/manifest/:deviceId")
  public async manifest(@requestParam("deviceId") deviceId: string, req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      const device = await this.loadDevice(deviceId, req);
      if (!device) return this.json({}, 401);
      if (device.contentType !== SCREEN_CONTENT_TYPE || !device.contentId) return this.json({ error: "Device is not a scheduled screen" }, 404);
      const manifest = await ScreenManifestHelper.buildCached(this.repos, device.id, device.churchId, device.contentId, true);
      if (!manifest) {
        const now = new Date();
        const timeZone = await ScreenManifestHelper.churchTimeZone(device.churchId);
        return {
          timeZone,
          screenGroupName: "",
          generatedAt: now.toISOString(),
          rev: "empty",
          validUntil: new Date(now.getTime() + ScreenScheduleHelper.WINDOW_DAYS * 24 * 60 * 60 * 1000).toISOString(),
          fallbackTitle: null,
          fallback: [],
          occurrences: []
        };
      }
      return manifest;
    });
  }

  private static parseStatus(value: unknown): Record<string, unknown> {
    if (!value) return {};
    if (typeof value === "string") {
      try {
        const parsed = JSON.parse(value);
        return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
      } catch {
        return {};
      }
    }
    return typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  }

  @httpPost("/status/:deviceId")
  public async status(@requestParam("deviceId") deviceId: string, req: express.Request<{}, {}, unknown>, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      const device = await this.loadDevice(deviceId, req);
      if (!device) return this.json({}, 401);
      const forwarded = (req.header("x-forwarded-for") || "").split(",")[0].trim();
      const ipAddress = forwarded || req.ip || undefined;
      const prevStatus = ScreenController.parseStatus(device.status);
      const syncRequestedAt = typeof prevStatus.syncRequestedAt === "string" ? prevStatus.syncRequestedAt : null;
      const incoming = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? (req.body as Record<string, unknown>) : null;
      const statusToSave = incoming && syncRequestedAt ? { ...incoming, syncRequestedAt } : (req.body ?? null);
      await getMessagingModuleGateway().saveDeviceStatus(device.churchId, device.id, statusToSave, ipAddress);
      let configHash: string | null = null;
      let hasProviderFolder = false;
      if (device.contentType === SCREEN_CONTENT_TYPE && device.contentId) {
        try {
          const state = await ScreenManifestHelper.configState(this.repos, device.churchId, device.contentId, syncRequestedAt);
          configHash = state.configHash;
          hasProviderFolder = state.hasProviderFolder;
        } catch (e) {
          console.error("Screen status: configState failed", e);
        }
      }
      return {
        contentType: device.contentType || null,
        contentId: device.contentId || null,
        configHash,
        hasProviderFolder
      };
    });
  }

  @httpPost("/sync")
  public async sync(req: express.Request<{}, {}, { screenId?: string; screenGroupId?: string }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.plans.edit)) return this.json({}, 401);
      const { screenId, screenGroupId } = req.body || {};
      const devices: ScreenDevice[] = await getMessagingModuleGateway().loadDevicesByApp(au.churchId, "FreePlay");
      const targets = devices.filter((d) => {
        if (d.contentType !== SCREEN_CONTENT_TYPE) return false;
        if (screenId) return d.id === screenId;
        if (screenGroupId) return d.contentId === screenGroupId;
        return true;
      });
      const requestedAt = new Date().toISOString();
      const requested = await getMessagingModuleGateway().requestDeviceSync(au.churchId, targets.map((d) => d.id), requestedAt);
      return { requested, syncRequestedAt: requestedAt };
    });
  }

  @httpGet("/timeZone")
  public async timeZone(req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.plans.edit)) return this.json({}, 401);
      return { timeZone: await ScreenManifestHelper.churchTimeZone(au.churchId) };
    });
  }

  @httpGet("/")
  public async getAll(req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.plans.edit)) return this.json({}, 401);
      const devices: ScreenDevice[] = await getMessagingModuleGateway().loadDevicesByApp(au.churchId, "FreePlay");
      const groups: ScreenGroup[] = this.repos.screenGroup.convertAllToModel(au.churchId, await this.repos.screenGroup.loadAll(au.churchId));
      const groupNames = new Map(groups.map((g) => [g.id, g.name]));
      return devices.map((d) => {
        const screenGroupId = d.contentType === SCREEN_CONTENT_TYPE ? d.contentId : null;
        return {
          id: d.id,
          deviceId: d.deviceId,
          label: d.label,
          deviceInfo: d.deviceInfo,
          ipAddress: d.ipAddress || null,
          registrationDate: d.registrationDate,
          lastActiveDate: d.lastActiveDate,
          contentType: d.contentType,
          contentId: d.contentId,
          screenGroupId,
          screenGroupName: screenGroupId ? groupNames.get(screenGroupId) || null : null,
          status: d.status ?? null
        };
      });
    });
  }
}
