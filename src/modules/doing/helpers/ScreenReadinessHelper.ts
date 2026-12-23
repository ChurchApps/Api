import { getMembershipModuleGateway, getMessagingModuleGateway } from "../../../shared/modules/index.js";
import { NotificationService } from "../../../shared/helpers/NotificationService.js";
import type { ScreenDevice } from "../controllers/types.js";
import { Repos } from "../repositories/index.js";
import { CustomProviderResolver } from "./CustomProviderResolver.js";
import { ProviderAuthHelper } from "./ProviderAuthHelper.js";
import { ScreenManifestHelper } from "./ScreenManifestHelper.js";
import { ScreenScheduleHelper } from "./ScreenScheduleHelper.js";

export const READINESS_SETTING_KEY = "freeplayReadinessEmail";
const SENT_SETTING_KEY = "freeplayReadinessSent";
const ADMIN_URL = "https://admin.freeplay.church";
const HOUR_MS = 60 * 60 * 1000;
const START_HOUR = 9;
const END_HOUR = 20;
// A TV nobody has turned on for a month is retired, not broken.
const RETIRED_MS = 30 * 24 * HOUR_MS;

export interface ReadinessSettings {
  enabled: boolean;
  personIds: string[];
}

interface Problem {
  id: string;
  name: string;
  detail: string;
}

const esc = (s: unknown): string =>
  String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;" }[c] as string));

const parseObject = (value: unknown): Record<string, unknown> => {
  try {
    const parsed = typeof value === "string" ? JSON.parse(value) : value;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
};

/** The opt-in Saturday email listing FreePlay screens that aren't ready for Sunday and provider logins that stopped working. */
export class ScreenReadinessHelper {
  static parseSettings(value: string | null | undefined): ReadinessSettings {
    const parsed = parseObject(value);
    const personIds = Array.isArray(parsed.personIds) ? parsed.personIds.filter((id): id is string => typeof id === "string") : [];
    return { enabled: parsed.enabled === true, personIds };
  }

  static async run(repos: Repos, now = new Date()): Promise<{ emails: number }> {
    const totals = { emails: 0 };
    for (const setting of await getMembershipModuleGateway().loadSettingsByKey(READINESS_SETTING_KEY)) {
      const { enabled, personIds } = this.parseSettings(setting.value);
      if (!enabled || personIds.length === 0) continue;
      try {
        totals.emails += await this.runChurch(repos, setting.churchId, personIds, now);
      } catch (e) {
        console.error(`[ScreenReadinessHelper] church ${setting.churchId} failed:`, e);
      }
    }
    return totals;
  }

  private static async runChurch(repos: Repos, churchId: string, personIds: string[], now: Date): Promise<number> {
    const timeZone = await ScreenManifestHelper.churchTimeZone(churchId);
    const wall = ScreenScheduleHelper.toWallClock(now, timeZone);
    if (wall.getDay() !== 6 || wall.getHours() < START_HOUR || wall.getHours() >= END_HOUR) return 0;
    const sundayEnd = ScreenScheduleHelper.fromWallClock(new Date(wall.getFullYear(), wall.getMonth(), wall.getDate() + 1, 23, 59, 59), timeZone);
    const week = `${wall.getFullYear()}-${wall.getMonth() + 1}-${wall.getDate()}`;

    const gateway = getMembershipModuleGateway();
    const sent = parseObject(await gateway.loadSetting(churchId, SENT_SETTING_KEY));
    const alreadySent = new Set<unknown>(sent.week === week && Array.isArray(sent.ids) ? sent.ids : []);
    const devices: ScreenDevice[] = await getMessagingModuleGateway().loadDevicesByApp(churchId, "FreePlay");
    const screens = (await Promise.all(devices.filter((d) => !alreadySent.has(d.id)).map((d) => this.screenProblem(repos, churchId, d, sundayEnd, now)))).filter(Boolean);
    const providers = (await this.providerProblems(repos, churchId)).filter((p) => !alreadySent.has(p.id));
    if (screens.length + providers.length === 0) return 0;

    // Saved first: a failed send means a missed email, never a repeated one.
    await gateway.saveSetting(churchId, SENT_SETTING_KEY, JSON.stringify({ week, ids: [...alreadySent, ...screens.map((p) => p.id), ...providers.map((p) => p.id)] }));
    const subject = screens.length > 0
      ? `${screens.length} screen${screens.length === 1 ? " isn't" : "s aren't"} ready for Sunday`
      : `Reconnect ${providers.map((p) => p.name).join(", ")} in FreePlay`;
    const html = this.buildHtml(screens, providers);
    const result = await NotificationService.createNotifications(personIds, churchId, "screen", churchId, subject, `${ADMIN_URL}/screens`, undefined, {
      category: "tasks",
      deliveryStartLevel: 2,
      emailImmediate: true,
      emailByPerson: Object.fromEntries(personIds.map((id) => [id, { subject, html }]))
    });
    return Array.isArray(result) ? result.length : 0;
  }

  private static async screenProblem(repos: Repos, churchId: string, device: ScreenDevice, sundayEnd: Date, now: Date): Promise<Problem | null> {
    if (device.contentType !== "freeplayScreen" || !device.contentId) return null;
    const lastSeen = new Date(device.lastActiveDate || 0).getTime();
    if (now.getTime() - lastSeen > RETIRED_MS) return null;
    const status = parseObject(device.status);
    const count = (value: unknown) => (Array.isArray(value) ? value.length : 0);
    const missing = count(status.missing);
    const stale = count(status.stale);
    let detail = "";
    if (missing > 0) detail = `${missing} file${missing === 1 ? "" : "s"} not downloaded`;
    else if (stale > 0) detail = `${stale} event${stale === 1 ? "" : "s"} couldn't be updated from the content provider, so older content may play`;
    else if (typeof status.readyThrough !== "string") detail = "hasn't downloaded its schedule yet";
    else if (!(Date.parse(status.readyThrough) >= sundayEnd.getTime())) detail = "doesn't have everything for Sunday. Turn it on and leave it online until it catches up";
    else if (typeof status.configHash === "string" && now.getTime() - lastSeen > HOUR_MS) {
      const syncRequestedAt = typeof status.syncRequestedAt === "string" ? status.syncRequestedAt : null;
      if ((await ScreenManifestHelper.configState(repos, churchId, device.contentId, syncRequestedAt)).configHash !== status.configHash) detail = "was off when its calendar last changed. Turn it on so it can update";
    }
    return detail ? { id: device.id, name: device.label || "Unnamed screen", detail } : null;
  }

  private static async providerProblems(repos: Repos, churchId: string): Promise<Problem[]> {
    const result: Problem[] = [];
    for (const auth of await ProviderAuthHelper.loadFailed(repos, churchId)) {
      // One more try, so a passing outage isn't reported.
      await ProviderAuthHelper.getAuth(repos, churchId, auth.ministryId, auth.providerId);
      if (!(await ProviderAuthHelper.loadFailed(repos, churchId)).some((a) => a.id === auth.id)) continue;
      const provider = await CustomProviderResolver.resolveProvider(churchId, auth.providerId);
      result.push({ id: auth.id, name: provider?.name || auth.providerId, detail: "needs to be connected again" });
    }
    return result;
  }

  private static buildHtml(screens: Problem[], providers: Problem[]): string {
    const list = (items: Problem[]) => `<ul>${items.map((p) => `<li><strong>${esc(p.name)}</strong>: ${esc(p.detail)}.</li>`).join("")}</ul>`;
    const parts = ["<h2>FreePlay check for Sunday</h2>"];
    if (screens.length > 0) parts.push("<p>These screens may not play everything on Sunday:</p>", list(screens), `<p><a href="${ADMIN_URL}/screens">View screens</a></p>`);
    if (providers.length > 0) parts.push("<p>FreePlay can no longer sign in to these content providers:</p>", list(providers), `<p><a href="${ADMIN_URL}/providers">View providers</a></p>`);
    return parts.join("");
  }
}
