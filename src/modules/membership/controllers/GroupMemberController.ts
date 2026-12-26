import { controller, httpGet, httpPost, httpDelete, requestParam } from "inversify-express-utils";
import express from "express";
import { AuthenticatedUser } from "@churchapps/apihelper";
import { MembershipBaseController } from "./MembershipBaseController.js";
import { Permissions, UserChurchHelper } from "../helpers/index.js";
import { personIdSet } from "../helpers/personIds.js";
import { GroupMember } from "../models/index.js";
import { BulkGroupMemberRequest } from "../models/requests.js";
import { WebhookDispatcher } from "../../../shared/webhooks/index.js";

@controller("/membership/groupmembers")
export class GroupMemberController extends MembershipBaseController {
  @httpGet("/my")
  public async getMy(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      return this.repos.groupMember.loadForPerson(au.churchId, au.personId);
    });
  }

  @httpGet("/public/leaders/:churchId/:groupId")
  public async getPublicLeaders(@requestParam("churchId") churchId: string, @requestParam("groupId") groupId: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      const group = await this.repos.group.load(churchId, groupId);
      if (!group || group.archived || group.confidential) return [];
      const result = await this.repos.groupMember.loadLeadersForGroup(churchId, groupId);
      return this.repos.groupMember.convertAllToModel(churchId, result);
    });
  }

  @httpGet("/public/:churchId/:groupId")
  public async getPublicMembers(@requestParam("churchId") churchId: string, @requestParam("groupId") groupId: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      const group = await this.repos.group.load(churchId, groupId);
      if (group?.confidential) return [];
      const rows = await this.repos.groupMember.loadPublicForGroup(churchId, groupId);
      return this.repos.groupMember.convertAllToPublicModel(churchId, rows);
    });
  }

  @httpGet("/basic/:groupId")
  public async getbasic(@requestParam("groupId") groupId: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      // Confidential-group rosters are members-or-staff only.
      const group = await this.repos.group.load(au.churchId, groupId);
      if (group?.confidential && !au.groupIds?.includes(groupId) && !au.checkAccess(Permissions.groupMembers.view)) return this.json({}, 401);
      const result = await this.repos.groupMember.loadForGroup(au.churchId, groupId);
      return this.repos.groupMember.convertAllToBasicModel(au.churchId, this.filterMinors(result, au, groupId));
    });
  }

  @httpGet("/:id")
  public async get(@requestParam("id") id: string, req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.groupMembers.view)) return this.json({}, 401);
      const data = await this.repos.groupMember.load(au.churchId, id);
      return this.repos.groupMember.convertToModel(au.churchId, data);
    });
  }

  @httpGet("/")
  public async getAll(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const canViewAll = au.checkAccess(Permissions.groupMembers.view);
      // Attendance takers are not members of every class they record. They get the
      // name roster only; contact fields stay stripped unless they also have View.
      const canTakeAttendance = au.checkAccess(Permissions.attendance.view) || au.checkAccess(Permissions.attendance.edit);
      // The token's groupIds are fixed at sign-in, so a group joined since then is checked live.
      const inGroups = async (ids: string[]) => {
        if (canViewAll) return true;
        const memberships = new Set(au.groupIds);
        if (ids.every((id) => memberships.has(id))) return true;
        if (!au.personId) return false;
        const live = await this.repos.groupMember.loadForPerson(au.churchId, au.personId);
        for (const member of live) memberships.add(member.groupId);
        return ids.every((id) => memberships.has(id));
      };
      let result = null;
      if (req.query.groupId !== undefined) {
        const groupId = req.query.groupId.toString();
        if (!(await inGroups([groupId]))) {
          if (!canTakeAttendance) return this.json({}, 401);
          const group = await this.repos.group.load(au.churchId, groupId);
          if (!group || group.confidential) return this.json({}, 401);
        }
        result = this.filterMinors(await this.repos.groupMember.loadForGroup(au.churchId, groupId), au, groupId);
      } else if (req.query.groupIds !== undefined) {
        const groupIds = req.query.groupIds.toString().split(",").filter(Boolean);
        if (!(await inGroups(groupIds))) return this.json({}, 401);
        const rows = await this.repos.groupMember.loadForGroups(au.churchId, groupIds);
        result = this.filterMinors(rows, au);
      } else if (req.query.personId !== undefined) {
        const personId = req.query.personId.toString();
        if (!canViewAll && personId !== au.personId) return this.json({}, 401);
        result = await this.repos.groupMember.loadForPerson(au.churchId, personId);
      } else {
        if (!canViewAll) return this.json({}, 401);
        result = await this.repos.groupMember.loadAll(au.churchId);
      }
      return this.stripContactInfo(this.repos.groupMember.convertAllToModel(au.churchId, result), au);
    });
  }

  // Roster rows embed the person's contact fields. Staff (groupMembers.view) and the group's
  // leaders keep them; any other viewer gets name/photo/role only (contact details go through
  // GET /people/:id, which applies the per-field visibility levels).
  private stripContactInfo(models: GroupMember[], au: AuthenticatedUser): GroupMember[] {
    if (!Array.isArray(models)) return models;
    if (au.checkAccess(Permissions.groupMembers.view)) return models;
    const ledGroups = new Set(au.leaderGroupIds);
    models.forEach((gm) => {
      if (!gm.person || ledGroups.has(gm.groupId)) return;
      delete gm.person.contactInfo;
      delete gm.person.householdId;
      delete gm.person.householdRole;
    });
    return models;
  }

  // Under-13 privacy: regular members see the roster without known minors;
  // staff and the group's leaders see everyone. Unknown birthDate stays visible.
  private filterMinors<T extends { groupId?: string; birthDate?: Date }>(rows: T[], au: AuthenticatedUser, groupId?: string): T[] {
    if (!Array.isArray(rows)) return rows;
    if (au.checkAccess(Permissions.groupMembers.view)) return rows;
    if (au.checkAccess(Permissions.attendance.view) || au.checkAccess(Permissions.attendance.edit)) return rows;
    const ledGroups = new Set(au.leaderGroupIds);
    const cutoff = new Date();
    cutoff.setFullYear(cutoff.getFullYear() - 13);
    return rows.filter((r) => !r.birthDate || ledGroups.has(groupId ?? r.groupId) || new Date(r.birthDate) <= cutoff);
  }

  @httpPost("/")
  public async save(req: express.Request<{}, {}, GroupMember[] | GroupMember>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.groupMembers.edit)) {
        return this.json({ error: "Unauthorized" }, 401);
      }

      const members = Array.isArray(req.body) ? req.body : [req.body];
      if (members.some((gm) => !gm || (!gm.id && (!gm.groupId || !gm.personId)))) return this.json({ error: "groupId and personId are required" }, 400);

      const promises: Promise<GroupMember>[] = [];
      const rosters = new Map<string, Map<string, GroupMember>>();
      for (const gm of members) {
        gm.churchId = au.churchId;
        const isNew = !gm.id;
        if (isNew && gm.groupId && gm.personId) {
          let roster = rosters.get(gm.groupId);
          if (!roster) {
            const rows = await this.repos.groupMember.loadForGroup(au.churchId, gm.groupId);
            roster = new Map<string, GroupMember>();
            for (const row of rows) if (!roster.has(row.personId)) roster.set(row.personId, row);
            rosters.set(gm.groupId, roster);
          }
          const existing = roster.get(gm.personId);
          if (existing) {
            promises.push(Promise.resolve(existing));
            continue;
          }
          roster.set(gm.personId, gm);
        }
        promises.push(
          this.repos.groupMember.save(gm).then(async (saved) => {
            if (isNew) {
              await this.repos.groupMemberHistory.log(au.churchId, saved.groupId, saved.personId, "joined");
              await WebhookDispatcher.emit(au.churchId, "group.member.added", saved);
            }
            return saved;
          })
        );
      }
      const result = await Promise.all(promises);

      // Create userChurch records for members with matching users
      for (const gm of result) {
        await UserChurchHelper.createForGroupMember(au.churchId, gm.personId);
      }

      return this.repos.groupMember.convertAllToModel(au.churchId, result);
    });
  }

  @httpPost("/bulk-add")
  public async bulkAdd(req: express.Request<{}, {}, BulkGroupMemberRequest>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.groupMembers.edit)) return this.json({ error: "Unauthorized" }, 401);

      const groupId = req.body?.groupId;
      if (!groupId) return this.json({ error: "groupId is required" }, 400);
      const personIds = personIdSet(req.body?.personIds);
      if (!personIds.size) return this.json({ error: "personIds is required" }, 400);

      const existing = await this.repos.groupMember.loadForGroup(au.churchId, groupId);
      const existingPersonIds = new Set(existing.map((gm) => gm.personId));
      const newPersonIds = [...personIds].filter((id) => !existingPersonIds.has(id));

      const batch = await this.repos.batch.create({ churchId: au.churchId, userId: au.id, source: "bulk-add", label: `Add ${newPersonIds.length} group members`, status: "open" });

      const addedIds: string[] = [];
      for (const personId of newPersonIds) {
        const saved = await this.repos.groupMember.save({ churchId: au.churchId, groupId, personId, leader: false });
        await UserChurchHelper.createForGroupMember(au.churchId, personId);
        await this.repos.groupMemberHistory.log(au.churchId, groupId, personId, "joined");
        await WebhookDispatcher.emit(au.churchId, "group.member.added", saved);
        addedIds.push(saved.personId);
      }

      await this.repos.batch.complete(au.churchId, batch.id, addedIds.length);
      return this.json({ success: true, addedIds, count: addedIds.length, batchId: batch.id });
    });
  }

  @httpPost("/bulk-remove")
  public async bulkRemove(req: express.Request<{}, {}, BulkGroupMemberRequest>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.groupMembers.edit)) return this.json({ error: "Unauthorized" }, 401);

      const groupId = req.body?.groupId;
      if (!groupId) return this.json({ error: "groupId is required" }, 400);
      const personIds = personIdSet(req.body?.personIds);
      if (!personIds.size) return this.json({ error: "personIds is required" }, 400);

      const existing = await this.repos.groupMember.loadForGroup(au.churchId, groupId);
      const toRemove = existing.filter((gm) => personIds.has(gm.personId));
      const removedIds = toRemove.map((gm) => gm.personId);

      const batch = await this.repos.batch.create({ churchId: au.churchId, userId: au.id, source: "bulk-remove", label: `Remove ${toRemove.length} group members`, status: "open" });

      await this.repos.groupMember.deleteForGroupAndPeople(au.churchId, groupId, removedIds);
      for (const gm of toRemove) {
        await this.repos.groupMemberHistory.log(au.churchId, groupId, gm.personId, "left");
        await WebhookDispatcher.emit(au.churchId, "group.member.removed", gm);
      }

      await this.repos.batch.complete(au.churchId, batch.id, toRemove.length);
      return this.json({ success: true, removedIds, count: toRemove.length, batchId: batch.id });
    });
  }

  @httpPost("/self")
  public async joinSelf(req: express.Request<{}, {}, { groupId: string }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const groupId = req.body?.groupId;
      if (!groupId) return this.json({ error: "groupId required" }, 400);
      if (!au.personId) return this.json({}, 401);

      const group = await this.repos.group.load(au.churchId, groupId);
      if (!group || group.archived) return this.json({ error: "Group not found" }, 404);

      // Ministry members can edit its plans, so joining one is always a leader's decision ("open" is only the default).
      if ((group.tags || "").split(",").includes("ministry")) return this.json({ error: "Group is closed to new members" }, 403);

      const policy = group.joinPolicy ?? "open";
      if (policy === "closed" || (group.confidential && policy !== "request")) return this.json({ error: "Group is closed to new members" }, 403);
      if (policy === "request") return this.json({ redirect: "request", error: "This group requires approval" }, 409);

      const existing = await this.repos.groupMember.loadForPerson(au.churchId, au.personId);
      const already = existing.find((m) => m.groupId === groupId);
      if (already) return this.repos.groupMember.convertToModel(au.churchId, already);

      const member: GroupMember = { churchId: au.churchId, groupId, personId: au.personId, leader: false };
      const saved = await this.repos.groupMember.save(member);
      await UserChurchHelper.createForGroupMember(au.churchId, saved.personId);
      await this.repos.groupMemberHistory.log(au.churchId, groupId, saved.personId, "joined");
      await WebhookDispatcher.emit(au.churchId, "group.member.added", saved);
      return this.repos.groupMember.convertToModel(au.churchId, saved);
    });
  }

  @httpDelete("/:id")
  public async delete(@requestParam("id") id: string, req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.groupMembers.edit)) return this.json({}, 401);
      const existing = await this.repos.groupMember.load(au.churchId, id);
      await this.repos.groupMember.delete(au.churchId, id);
      if (existing) await this.repos.groupMemberHistory.log(au.churchId, existing.groupId, existing.personId, "left");
      await WebhookDispatcher.emit(au.churchId, "group.member.removed", existing ?? { id, churchId: au.churchId });
      return {};
    });
  }
}
