import { controller, httpGet, httpPost } from "inversify-express-utils";
import express from "express";
import { MessagingBaseController } from "./MessagingBaseController.js";
import { NotificationHelper } from "../helpers/NotificationHelper.js";
import { NotificationCategoryHelper } from "../helpers/NotificationCategoryHelper.js";
import { NotificationPreference } from "../models/index.js";
import { Permissions } from "../../../shared/helpers/Permissions.js";

const PREF_FIELDS = [
  "allowPush", "allowSms", "emailFrequency", "masterMute", "quietHoursStart", "quietHoursEnd", "timeZone", "maxPushPerDay"
] as const;

// New save shape: global controls plus sparse per-category overrides.
type PreferencesUpdate = Partial<Record<(typeof PREF_FIELDS)[number], unknown>> & {
  overrides?: { categoryKey?: string; channel?: string; optedIn?: boolean }[];
};

@controller("/messaging/notificationpreferences")
export class NotificationPreferenceController extends MessagingBaseController {

  @httpGet("/categories")
  public async categories(req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async () => NotificationCategoryHelper.all());
  }

  @httpGet("/my")
  public async loadMy(req: express.Request<{}, {}, []>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => this.resolve(au.churchId, au.personId));
  }

  @httpPost("/")
  public async save(req: express.Request<{}, {}, NotificationPreference[] | PreferencesUpdate>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!this.isAuthenticated(au)) return this.json({}, 401);
      // Legacy shape: an array of NotificationPreference rows. Kept working so
      // current B1App builds are unaffected (architecture §8.2).
      if (Array.isArray(req.body)) {
        const own = await this.repos.notificationPreference.loadByPersonId(au.churchId, au.personId);
        const promises: Promise<NotificationPreference>[] = [];
        req.body.forEach((item: NotificationPreference) => { item.id = own?.id; item.churchId = au.churchId; item.personId = au.personId; promises.push(this.repos.notificationPreference.save(item)); });
        const result = await Promise.all(promises);
        return this.repos.notificationPreference.convertAllToModel(result);
      }

      // New shape: global controls + sparse per-category overrides.
      const body = req.body || {};
      let pref = await this.repos.notificationPreference.loadByPersonId(au.churchId, au.personId);
      if (!pref) pref = await NotificationHelper.createNotificationPref(au.churchId, au.personId);
      for (const f of PREF_FIELDS) {
        if (body[f] !== undefined) (pref as Record<string, unknown>)[f] = body[f];
      }
      await this.repos.notificationPreference.save(pref);

      if (Array.isArray(body.overrides)) {
        for (const o of body.overrides) {
          if (!o?.categoryKey || !o?.channel) continue;
          if (NotificationCategoryHelper.isLocked(o.categoryKey)) continue; // locked categories can't be opted out of
          await this.repos.notificationPreferenceOverride.save({ churchId: au.churchId, personId: au.personId, categoryKey: o.categoryKey, channel: o.channel, optedIn: !!o.optedIn });
        }
      }
      return this.resolve(au.churchId, au.personId);
    });
  }

  // Staff with Texting Send can read and set one person's Text reminders switch (issue #1600). Only allowSms is touched.
  @httpGet("/person/:personId/sms")
  public async loadPersonSms(req: express.Request<{ personId: string }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.texting.send)) return this.json({}, 401);
      const pref = await this.repos.notificationPreference.loadByPersonId(au.churchId, req.params.personId);
      return { allowSms: !!pref?.allowSms };
    });
  }

  @httpPost("/person/:personId/sms")
  public async savePersonSms(req: express.Request<{ personId: string }, {}, { allowSms: boolean }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.texting.send)) return this.json({}, 401);
      const personId = req.params.personId;
      let pref = await this.repos.notificationPreference.loadByPersonId(au.churchId, personId);
      if (!pref) pref = await NotificationHelper.createNotificationPref(au.churchId, personId);
      pref.allowSms = !!req.body?.allowSms;
      await this.repos.notificationPreference.save(pref);
      return { allowSms: pref.allowSms };
    });
  }

  private resolve = async (churchId: string, personId: string) => {
    let pref = await this.repos.notificationPreference.loadByPersonId(churchId, personId);
    if (!pref) pref = await NotificationHelper.createNotificationPref(churchId, personId);
    const overrides = (await this.repos.notificationPreferenceOverride.loadForPerson(churchId, personId)) || [];
    const categories = NotificationCategoryHelper.all().map((cat) => ({
      categoryKey: cat.categoryKey,
      displayName: cat.displayName,
      tier: cat.tier,
      locked: cat.tier === 0,
      allowedChannels: cat.allowedChannels,
      channels: {
        push: NotificationCategoryHelper.effectiveOptIn(cat.categoryKey, "push", overrides),
        email: NotificationCategoryHelper.effectiveOptIn(cat.categoryKey, "email", overrides),
        in_app: NotificationCategoryHelper.effectiveOptIn(cat.categoryKey, "in_app", overrides),
        sms: NotificationCategoryHelper.effectiveOptIn(cat.categoryKey, "sms", overrides)
      }
    }));
    // Additive: legacy clients keep reading allowPush/emailFrequency at the top level.
    return { ...pref, categories };
  };
}
