import { controller, httpGet, httpPost } from "inversify-express-utils";
import express from "express";
import type { AuthenticatedUser } from "@churchapps/apihelper";
import { DoingBaseController } from "./DoingBaseController.js";
import { Permissions } from "../../../shared/helpers/index.js";
import { getMembershipModuleGateway } from "../../../shared/modules/index.js";
import { READINESS_SETTING_KEY, ReadinessSettings, ScreenReadinessHelper } from "../helpers/ScreenReadinessHelper.js";

// Settings for the opt-in Saturday email about screens that aren't ready for Sunday.
@controller("/doing/screenReadiness")
export class ScreenReadinessController extends DoingBaseController {
  // The people who can already manage screens: anyone who can edit plans, church admins and the person asking.
  private async allowedPersonIds(au: AuthenticatedUser): Promise<string[]> {
    const gateway = getMembershipModuleGateway();
    const lists = await Promise.all([gateway.loadPersonIdsWithPermission(au.churchId, "Plans", "Edit"), gateway.loadPersonIdsWithPermission(au.churchId, "Domain", "Admin")]);
    return [...new Set([au.personId, ...lists.flat()])].filter(Boolean);
  }

  @httpGet("/")
  public async get(req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.plans.edit)) return this.json({}, 401);
      const gateway = getMembershipModuleGateway();
      const settings = ScreenReadinessHelper.parseSettings(await gateway.loadSetting(au.churchId, READINESS_SETTING_KEY));
      const allowed = await this.allowedPersonIds(au);
      const people = await gateway.loadPeople(au.churchId, allowed);
      return {
        enabled: settings.enabled,
        personIds: settings.personIds.filter((id) => allowed.includes(id)),
        people: people.map((p) => ({ id: p.id, displayName: p.displayName })).sort((a, b) => (a.displayName || "").localeCompare(b.displayName || ""))
      };
    });
  }

  @httpPost("/")
  public async save(req: express.Request<{}, {}, Partial<ReadinessSettings>>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.plans.edit)) return this.json({}, 401);
      const requested = ScreenReadinessHelper.parseSettings(JSON.stringify(req.body || {}));
      const allowed = new Set(await this.allowedPersonIds(au));
      const settings: ReadinessSettings = { enabled: requested.enabled, personIds: [...new Set(requested.personIds)].filter((id) => allowed.has(id)) };
      if (settings.enabled && settings.personIds.length === 0) return this.json({ error: "Choose at least one person" }, 400);
      await getMembershipModuleGateway().saveSetting(au.churchId, READINESS_SETTING_KEY, JSON.stringify(settings));
      return settings;
    });
  }
}
