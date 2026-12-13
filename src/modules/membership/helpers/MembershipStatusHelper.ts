import type { Repos } from "../repositories/index.js";
import type { LoginUserChurch } from "../models/index.js";

export interface CustomMembershipStatus { name: string; base: string }
export interface MembershipStatusConfig { custom: CustomMembershipStatus[]; hidden: string[] }

// A church's own membership statuses. Each one behaves like a built-in "base" status, so every
// check that compares a status by name resolves it to its base first. Anything that is neither a
// built-in nor in the church's list resolves to itself and so passes no member/staff check.
export class MembershipStatusHelper {
  public static readonly SETTING_KEY = "membershipStatuses";
  public static readonly BUILT_IN = ["Visitor", "Guest", "Regular Attendee", "Member", "Staff", "Inactive", "Deceased"];
  public static readonly BASES = ["Guest", "Visitor", "Regular Attendee", "Member", "Staff", "Inactive"];
  public static readonly NEVER_HIDDEN = ["Guest", "Visitor"];
  public static readonly MAX_NAME_LENGTH = 30;
  public static readonly MAX_CUSTOM = 30;

  public static empty(): MembershipStatusConfig {
    return { custom: [], hidden: [] };
  }

  public static isBuiltIn(name: string): boolean {
    const lower = (name || "").trim().toLowerCase();
    return this.BUILT_IN.some((b) => b.toLowerCase() === lower);
  }

  public static parse(raw: unknown): MembershipStatusConfig {
    const result = this.empty();
    let data: unknown = raw;
    if (typeof raw === "string") {
      if (!raw.trim()) return result;
      try { data = JSON.parse(raw); } catch { return result; }
    }
    if (!data || typeof data !== "object") return result;
    const obj = data as { custom?: unknown; hidden?: unknown };

    if (Array.isArray(obj.custom)) {
      const seen = new Set<string>();
      for (const entry of obj.custom) {
        if (result.custom.length >= this.MAX_CUSTOM) break;
        if (!entry || typeof entry !== "object") continue;
        const name = typeof (entry as CustomMembershipStatus).name === "string" ? (entry as CustomMembershipStatus).name.trim() : "";
        const base = (entry as CustomMembershipStatus).base;
        if (!name || name.length > this.MAX_NAME_LENGTH) continue;
        if (this.isBuiltIn(name)) continue;
        if (typeof base !== "string" || !this.BASES.includes(base)) continue;
        const key = name.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        result.custom.push({ name, base });
      }
    }

    if (Array.isArray(obj.hidden)) {
      for (const h of obj.hidden) {
        if (typeof h !== "string") continue;
        if (!this.BUILT_IN.includes(h) || this.NEVER_HIDDEN.includes(h)) continue;
        if (!result.hidden.includes(h)) result.hidden.push(h);
      }
    }
    return result;
  }

  // Built-in or unknown → unchanged; a church status → its base.
  public static resolve(status: string | null | undefined, config?: MembershipStatusConfig): string | undefined {
    if (status === null || status === undefined) return status ?? undefined;
    if (!config || config.custom.length === 0) return status;
    const lower = status.trim().toLowerCase();
    const match = config.custom.find((c) => c.name.toLowerCase() === lower);
    return match ? match.base : status;
  }

  // The given built-in statuses plus every church status that behaves like one of them (for SQL IN lists).
  public static expand(bases: string[], config?: MembershipStatusConfig): string[] {
    const result = [...bases];
    config?.custom.forEach((c) => { if (bases.includes(c.base) && !result.includes(c.name)) result.push(c.name); });
    return result;
  }

  // The base statuses each directory visibility tier lets in.
  public static directoryStatuses(directoryVisibility: string): string[] {
    switch (directoryVisibility) {
      case "Staff": return ["Staff"];
      case "Members": return ["Member", "Staff"];
      case "Regular Attendees": return ["Regular Attendee", "Member", "Staff"];
      case "Everyone": return ["Visitor", "Regular Attendee", "Member", "Staff"];
      default: return ["Member", "Staff"];
    }
  }

  public static options(config?: MembershipStatusConfig): { value: string; label: string }[] {
    const result = this.BUILT_IN.map((s) => ({ value: s, label: s }));
    config?.custom.forEach((c) => result.push({ value: c.name, label: c.name }));
    return result;
  }

  public static async load(churchId: string, repos: Pick<Repos, "setting">): Promise<MembershipStatusConfig> {
    if (!churchId) return this.empty();
    const rows = await repos.setting.loadPublicSettings(churchId);
    const row = rows?.find((s: { keyName?: string }) => s.keyName === this.SETTING_KEY);
    return this.parse(row?.value);
  }

  // Stamps person.membershipStatusBase on each church a user signs in to, so the token carries the
  // base status the access checks compare. The login response still shows the person's own status.
  public static async applyBases(userChurches: LoginUserChurch[], repos: Pick<Repos, "setting">, reuseResolved = false): Promise<void> {
    const withStatus = (userChurches || []).filter((uc) => uc?.church?.id && uc.person?.membershipStatus &&
      !this.isBuiltIn(uc.person.membershipStatus) && (!reuseResolved || uc.person.membershipStatusBase === undefined));
    if (withStatus.length === 0) return;
    try {
      const churchIds = Array.from(new Set(withStatus.map((uc) => uc.church.id)));
      const rows = await repos.setting.loadMulipleChurches([this.SETTING_KEY], churchIds);
      withStatus.forEach((uc) => {
        const row = rows?.find((s: { churchId?: string }) => s.churchId === uc.church.id);
        uc.person.membershipStatusBase = this.resolve(uc.person.membershipStatus, this.parse(row?.value));
      });
    } catch {
      // Fail closed: an unresolved custom status passes no member or staff check.
    }
  }
}
