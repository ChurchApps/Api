import { controller, httpGet, httpPost, httpDelete, requestParam } from "inversify-express-utils";
import express from "express";
import crypto from "crypto";
import { MessagingBaseController } from "./MessagingBaseController.js";
import { Device } from "../models/index.js";
import { Permissions } from "../../../shared/helpers/Permissions.js";
import { DevicePairRateLimiter } from "../helpers/DevicePairRateLimiter.js";

@controller("/messaging/devices")
export class DeviceController extends MessagingBaseController {
  // authz-exempt: self-service device registration — lookup and new device churchId are forced to au.churchId from the JWT
  @httpPost("/enroll")
  public async enroll(req: express.Request<{}, {}, Device>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!this.isAuthenticated(au)) return this.json({}, 401);
      // Look up existing device by fcmToken and churchId (for mobile app registration)
      let result = await this.repos.device.loadByFcmToken(au.churchId, req.body.fcmToken);

      // Fall back to deviceId lookup for pairing code flow
      if (!result && req.body.deviceId) {
        result = await this.repos.device.loadByDeviceId(req.body.deviceId);
      }

      if (result) {
        if (result.churchId && result.churchId !== au.churchId) result = null;
      }
      if (result) {
        result.fcmToken = req.body.fcmToken || result.fcmToken;
        result.personId = au.personId || result.personId;
        result.label = req.body.label || result.label;
        result.deviceInfo = req.body.deviceInfo || result.deviceInfo;
        result.lastActiveDate = new Date();
        await this.repos.device.save(result);
      } else {
        const device: Device = {
          churchId: au.churchId,
          appName: req.body.appName || "B1Mobile",
          deviceId: req.body.deviceId,
          personId: au.personId,
          fcmToken: req.body.fcmToken,
          label: req.body.label,
          deviceInfo: req.body.deviceInfo,
          registrationDate: new Date(),
          lastActiveDate: new Date()
        };
        result = await this.repos.device.save(device);
      }
      return { ...result, secret: undefined };
    });
  }

  @httpGet("/pair/:pairingCode")
  public async pair(@requestParam("pairingCode") pairingCode: string, req: express.Request<{}, {}, {}>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      // Codes are short, so only signed-in users may try them and every attempt counts toward a cap.
      if (!this.isAuthenticated(au)) return this.json({}, 401);
      if (!(await DevicePairRateLimiter.consume(au.id, au.churchId))) return this.json({ error: "Too many pairing attempts. Please try again later." }, 429);
      const existing = await this.repos.device.loadByPairingCode(pairingCode);
      if (existing && DeviceController.isCodeLive(existing)) {
        const fields: { churchId: string; personId: string; contentType?: string; contentId?: string } = { churchId: au.churchId, personId: au.personId };
        if (req.query.contentType) fields.contentType = req.query.contentType as string;
        if (req.query.contentId) fields.contentId = req.query.contentId as string;
        if (await this.repos.device.claim(existing.id, fields, existing)) {
          const { secret: _secret, ...device } = { ...existing, ...fields, pairingCode: "" };
          return { success: true, device };
        }
      }
      return { success: false };
    });
  }

  @httpPost("/enrollAnon")
  public async enrollAnon(req: express.Request<{}, {}, Device>, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      const pairingCode = await this.generateUniquePairingCode();
      const secret = crypto.randomBytes(16).toString("hex");
      let device = await this.repos.device.loadByDeviceId(req.body.deviceId);
      if (device) {
        device.pairingCode = pairingCode;
        device.secret = secret;
        if (req.body.deviceInfo) device.deviceInfo = req.body.deviceInfo;
        // Re-enrolling starts a fresh pairing: the device leaves the church it was paired to.
        device.churchId = null;
        device.personId = null;
        device.contentType = null;
        device.contentId = null;
        device.lastActiveDate = new Date();
      } else {
        device = {
          deviceId: req.body.deviceId,
          appName: req.body.appName || "LessonsApp",
          deviceInfo: req.body.deviceInfo || undefined,
          pairingCode,
          secret,
          registrationDate: new Date(),
          lastActiveDate: new Date()
        };
      }
      return await this.repos.device.save(device);
    });
  }

  @httpGet("/status/:deviceId")
  public async status(@requestParam("deviceId") deviceId: string, req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      const device = await this.repos.device.loadByDeviceId(deviceId);
      if (!device) return { paired: false };
      return {
        paired: !!device.contentType,
        contentType: device.contentType,
        contentId: device.contentId,
        churchId: device.churchId,
        pairingCode: device.pairingCode
      };
    });
  }

  private generatePairingCode(): string {
    const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ";
    const bytes = crypto.randomBytes(4);
    return Array.from(bytes, (b) => chars[b % chars.length]).join("");
  }

  // A code is live for 15 minutes after enroll; a stale holder is cleared so pair can't match it.
  private static isCodeLive(device: Device): boolean {
    return !!device.lastActiveDate && new Date(device.lastActiveDate).getTime() > Date.now() - 15 * 60 * 1000;
  }

  private async generateUniquePairingCode(): Promise<string> {
    for (let attempt = 0; attempt < 20; attempt++) {
      const code = this.generatePairingCode();
      const holder = await this.repos.device.loadByPairingCode(code);
      if (!holder) return code;
      if (DeviceController.isCodeLive(holder)) continue;
      holder.pairingCode = "";
      await this.repos.device.save(holder);
      return code;
    }
    throw new Error("Could not allocate a pairing code");
  }

  @httpGet("/:churchId")
  public async loadByChurch(@requestParam("churchId") _churchId: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.content.edit) && !au.checkAccess(Permissions.messaging.admin)) return this.json({}, 401);
      const data = await this.repos.device.loadByChurchId(au.churchId);
      return this.repos.device.convertAllToModel(au.churchId, data);
    });
  }

  @httpGet("/:churchId/person/:personId")
  public async loadByPerson(@requestParam("churchId") _churchId: string, @requestParam("personId") personId: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (personId !== au.personId && !au.checkAccess(Permissions.content.edit) && !au.checkAccess(Permissions.messaging.admin)) return this.json({}, 401);
      const data = await this.repos.device.loadByPersonId(au.churchId, personId);
      return this.repos.device.convertAllToModel(au.churchId, data);
    });
  }

  @httpGet("/:churchId/:id")
  public async loadById(@requestParam("churchId") _churchId: string, @requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const data = await this.repos.device.loadById(au.churchId, id);
      if (data?.personId !== au.personId && !au.checkAccess(Permissions.content.edit) && !au.checkAccess(Permissions.messaging.admin)) return this.json({}, 401);
      return this.repos.device.convertToModel(au.churchId, data);
    });
  }

  // authz-exempt: self-service device registration — every device's churchId is forced to au.churchId from the JWT before save
  @httpPost("/")
  public async save(req: express.Request<{}, {}, Device[]>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const ownerById = new Map<string, string>();
      const screenSeen = new Map<string, Date>();
      for (const device of req.body) {
        if (!device.id) continue;
        const existing = await this.repos.device.loadById(au.churchId, device.id);
        if (!existing) return this.json({}, 401);
        if (existing.personId !== au.personId && !au.checkAccess(Permissions.content.edit) && !au.checkAccess(Permissions.messaging.admin)) return this.json({}, 401);
        ownerById.set(device.id, existing.personId || au.personId);
        // Only paired screens hold a secret. Someone editing one in FreePlayAdmin doesn't mean the TV is on.
        if (existing.secret) screenSeen.set(device.id, existing.lastActiveDate);
      }
      const promises: Promise<Device>[] = [];
      req.body.forEach((device) => {
        device.churchId = au.churchId;
        device.personId = device.id ? ownerById.get(device.id) : au.personId;
        device.secret = undefined;
        device.lastActiveDate = screenSeen.has(device.id) ? screenSeen.get(device.id) : new Date();
        if (!device.registrationDate) device.registrationDate = new Date();
        promises.push(this.repos.device.save(device));
      });
      const result = await Promise.all(promises);
      return this.repos.device.convertAllToModel(au.churchId, result);
    });
  }

  @httpDelete("/:churchId/:id")
  public async delete(@requestParam("churchId") _churchId: string, @requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const existing = await this.repos.device.loadById(au.churchId, id);
      if (existing?.personId !== au.personId && !au.checkAccess(Permissions.content.edit)) return this.json({}, 401);
      await this.repos.device.delete(au.churchId, id);
      return this.json({});
    });
  }
}
