import type { Api, LoginUserChurch } from "../models/index.js";
import type { Repos } from "../repositories/index.js";
import { MembershipStatusHelper } from "./MembershipStatusHelper.js";

type EveryoneRepos = {
  rolePermission?: Pick<Repos["rolePermission"], "loadEveryoneApis">;
  setting?: Pick<Repos["setting"], "loadMulipleChurches">;
};

// Grants a church's Everyone permissions additively to users who have a live person record in that church:
// Visitor / Regular Attendee / Member / Staff (and church statuses that behave like one of them) receive the
// church's full Everyone grants; Guests receive at most MembershipApi People > Edit Self; removed, missing,
// Inactive, Deceased, or unknown-status records receive none.
export class EveryonePermissionHelper {
  public static readonly FULL_EVERYONE_BASES = ["Visitor", "Regular Attendee", "Member", "Staff"];

  public static filterGuestApis(apis: Api[]): Api[] {
    const membership = (apis || []).find((a) => a.keyName === "MembershipApi");
    if (!membership) return [];
    const editSelf = (membership.permissions || []).filter((p) => p.contentType === "People" && p.action === "Edit Self");
    return editSelf.length > 0 ? [{ keyName: "MembershipApi", permissions: editSelf.map((p) => ({ ...p })) }] : [];
  }

  public static mergeApis(target: Api[], additions: Api[]): Api[] {
    (additions || []).forEach((addApi) => {
      let api = target.find((a) => a.keyName === addApi.keyName);
      if (!api) {
        api = { keyName: addApi.keyName, permissions: [] };
        target.push(api);
      }
      (addApi.permissions || []).forEach((perm) => {
        const dup = (api.permissions || []).some(
          (existing) =>
            existing.contentType === perm.contentType
            && existing.action === perm.action
            && (existing.contentId || "") === (perm.contentId || "")
        );
        if (!dup) api.permissions.push({ ...perm });
      });
    });
    return target;
  }

  public static async apply(userChurches: LoginUserChurch[], repos: EveryoneRepos, reuseResolvedStatuses = false, preloaded?: Record<string, Api[]>): Promise<void> {
    const candidates = (userChurches || []).filter((uc) => uc?.church?.id && uc.church.id !== "0" && uc.person?.id);
    if (candidates.length === 0 || !repos?.rolePermission?.loadEveryoneApis) return;

    if (repos.setting?.loadMulipleChurches) {
      await MembershipStatusHelper.applyBases(candidates, { setting: repos.setting as Repos["setting"] }, reuseResolvedStatuses);
    }

    const eligible = candidates.filter((uc) => {
      const base = uc.person.membershipStatusBase ?? uc.person.membershipStatus;
      return this.FULL_EVERYONE_BASES.includes(base) || base === "Guest";
    });
    if (eligible.length === 0) return;

    const churchIds = Array.from(new Set(eligible.map((uc) => uc.church.id)));
    const everyoneByChurch = preloaded ?? await repos.rolePermission.loadEveryoneApis(churchIds);

    eligible.forEach((uc) => {
      const churchEveryone = everyoneByChurch?.[uc.church.id] ?? [];
      if (churchEveryone.length === 0) return;
      const base = uc.person.membershipStatusBase ?? uc.person.membershipStatus;
      const toApply = base === "Guest" ? this.filterGuestApis(churchEveryone) : churchEveryone;
      if (toApply.length === 0) return;
      uc.apis ??= [];
      this.mergeApis(uc.apis, toApply);
    });
  }
}
