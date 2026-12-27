import { controller, httpPost, httpGet, requestParam, httpDelete } from "inversify-express-utils";
import express from "express";
import { sql } from "kysely";
import { MembershipBaseController } from "./MembershipBaseController.js";
import { Group } from "../models/index.js";
import { Permissions } from "../helpers/index.js";
import { ArrayHelper, SlugHelper } from "@churchapps/apihelper";
import { KyselyPool } from "../../../shared/infrastructure/KyselyPool.js";
import type { HealthSummaryRow } from "../repositories/GroupMemberRepo.js";
import type { GroupActionCountRow, MonthlyStatRow } from "../repositories/GroupMemberHistoryRepo.js";
import { WebhookDispatcher } from "../../../shared/webhooks/index.js";
// Only the doing.plans columns this controller filters on; selectAll still returns every column.
interface DoingPlansDb { plans: { id: string; churchId: string; planTypeId: string; serviceDate: Date } }

interface MembershipChanges { joins: number; leaves: number }

function indexChanges(rows: (GroupActionCountRow | MonthlyStatRow)[]) {
  const result = new Map<string, MembershipChanges>();
  for (const row of rows) {
    const key = "groupId" in row ? row.groupId : row.month;
    const changes = result.get(key) ?? { joins: 0, leaves: 0 };
    if (row.action === "joined") changes.joins = Number(row.count || 0);
    if (row.action === "left") changes.leaves = Number(row.count || 0);
    result.set(key, changes);
  }
  return result;
}

@controller("/membership/groups")
export class GroupController extends MembershipBaseController {
  protected override readonly requiresChurch = true;

  @httpGet("/search")
  public async search(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const campusId = req.query.campusId?.toString() ?? "";
      const serviceId = req.query.serviceId?.toString() ?? "";
      const serviceTimeId = req.query.serviceTimeId?.toString() ?? "";
      return this.repos.group.convertAllToModel(au.churchId, await this.repos.group.search(au.churchId, campusId, serviceId, serviceTimeId));
    });
  }

  @httpGet("/my/:tag")
  public async getMyTag(@requestParam("tag") tag: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const result = this.repos.group.convertAllToModel(au.churchId, await this.repos.group.loadAllForPerson(au.personId));
      return result.filter((g) => (g.tags || "").indexOf(tag) > -1);
    });
  }

  @httpGet("/my")
  public async getMy(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      return this.repos.group.convertAllToModel(au.churchId, await this.repos.group.loadForPerson(au.personId));
    });
  }

  @httpGet("/public/:churchId/slug/:slug")
  public async getPublicSlug(@requestParam("churchId") churchId: string, @requestParam("slug") slug: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      const group = await this.repos.group.loadPublicSlug(churchId, slug);
      return group ? this.repos.group.convertToModel(churchId, group) : this.json({ error: "Group not found" }, 404);
    });
  }

  @httpGet("/public/:churchId/label")
  public async getPublicLabel(@requestParam("churchId") churchId: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      const label = req.query.label.toString();
      return this.repos.group.convertAllToModel(churchId, await this.repos.group.publicLabel(churchId, label));
    });
  }

  @httpGet("/public/:churchId/list")
  public async getPublicList(@requestParam("churchId") churchId: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      const groups = this.repos.group.convertAllToModel(churchId, await this.repos.group.loadByTag(churchId, "standard"));
      return groups.filter((g) => !g.confidential);
    });
  }

  @httpGet("/public/:churchId/:id")
  public async getPublic(@requestParam("churchId") churchId: string, @requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      const group = await this.repos.group.load(churchId, id);
      return group && !group.archived && !group.confidential ? this.repos.group.convertToModel(churchId, group) : this.json({ error: "Group not found" }, 404);
    });
  }

  @httpGet("/tag/:tag")
  public async getByTag(@requestParam("tag") tag: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      return this.repos.group.convertAllToModel(au.churchId, await this.repos.group.loadByTag(au.churchId, tag));
    });
  }

  @httpGet("/public/:churchId/tag/:tag")
  public async getPublicByTag(@requestParam("churchId") churchId: string, @requestParam("tag") tag: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      const groups = this.repos.group.convertAllToModel(churchId, await this.repos.group.loadByTag(churchId, tag));
      return groups.filter((g) => !g.confidential);
    });
  }

  @httpGet("/health/summary")
  public async healthSummary(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.groupMembers.view)) return this.json({}, 401);
      const [groups, { members, changes }] = await Promise.all([
        this.repos.group.loadByTag(au.churchId, "standard"),
        this.loadHealth(au.churchId)
      ]);
      return groups.map((group) => {
        const row = members.get(group.id);
        return {
          groupId: group.id,
          name: group.name,
          categoryName: group.categoryName,
          ...this.healthStats(row, changes.get(group.id)),
          femaleCount: Number(row?.femaleCount || 0),
          maleCount: Number(row?.maleCount || 0)
        };
      });
    });
  }

  @httpGet("/:id/health")
  public async health(@requestParam("id") id: string, req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.groupMembers.view) && !au.leaderGroupIds?.includes(id)) return this.json({}, 401);
      const [{ members, changes }, monthlyRows, demographics] = await Promise.all([
        this.loadHealth(au.churchId, id),
        this.repos.groupMemberHistory.loadMonthlyStats(au.churchId, id, 12),
        this.repos.groupMember.loadDemographicsForGroup(au.churchId, id)
      ]);
      const byMonth = indexChanges(monthlyRows);

      // Fill the last 12 calendar months so charts get a continuous axis.
      const monthly: { month: string; joins: number; leaves: number }[] = [];
      const cursor = new Date();
      cursor.setDate(1);
      cursor.setMonth(cursor.getMonth() - 11);
      for (let i = 0; i < 12; i++) {
        const key = `${cursor.getFullYear()}-${String(cursor.getMonth() + 1).padStart(2, "0")}`;
        const counts = byMonth.get(key);
        monthly.push({ month: key, joins: counts?.joins ?? 0, leaves: counts?.leaves ?? 0 });
        cursor.setMonth(cursor.getMonth() + 1);
      }

      return { ...this.healthStats(members.get(id), changes.get(id)), monthly, demographics };
    });
  }

  private async loadHealth(churchId: string, groupId?: string) {
    const since = new Date();
    since.setDate(since.getDate() - 90);
    const [members, history] = await Promise.all([
      this.repos.groupMember.loadHealthSummary(churchId, groupId),
      this.repos.groupMemberHistory.loadCountsSince(churchId, since, groupId)
    ]);
    return { members: new Map(members.map((row) => [row.groupId, row])), changes: indexChanges(history) };
  }

  private healthStats(row: HealthSummaryRow | undefined, changes: MembershipChanges | undefined) {
    const memberCount = Number(row?.memberCount || 0);
    const joins90 = changes?.joins ?? 0;
    const leaves90 = changes?.leaves ?? 0;
    return {
      memberCount,
      leaderCount: Number(row?.leaderCount || 0),
      averageAge: row?.averageAge == null ? null : Math.round(Number(row.averageAge)),
      joins90,
      leaves90,
      churnRate90: this.churnRate(memberCount, joins90, leaves90)
    };
  }

  // Leaves over the period as a percent of the period's starting size (one decimal).
  private churnRate(memberCount: number, joins: number, leaves: number): number {
    const startCount = memberCount - joins + leaves;
    const base = startCount > 0 ? startCount : memberCount + leaves;
    return base > 0 ? Math.round((leaves / base) * 1000) / 10 : 0;
  }

  @httpGet("/:id/plans")
  public async getPlans(@requestParam("id") id: string, req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const isAdmin = au.checkAccess(Permissions.groups.edit) || au.checkAccess(Permissions.plans.edit);
      if (!isAdmin) {
        const member = await this.repos.groupMember.loadForPerson(au.churchId, au.personId);
        const isMember = Array.isArray(member) && member.some((m) => m.groupId === id);
        if (!isMember) return this.json({ error: "Not a member of this group" }, 403);
      }
      const associations = (await this.repos.associatedGroup.loadByGroup(au.churchId, id, "planType")) as { contentId: string; settings: string | null }[];
      if (associations.length === 0) return [];
      const doingDb = KyselyPool.getDb<DoingPlansDb>("doing");
      return doingDb.selectFrom("plans").selectAll()
        .where("churchId", "=", au.churchId)
        .where((eb) => eb.or(associations.map((a) => {
          const base = eb("planTypeId", "=", a.contentId);
          if (a.settings === "past") return eb.and([base, eb("serviceDate", "<", sql<Date>`CURDATE() + INTERVAL 1 DAY`)]);
          if (a.settings === "future") return eb.and([base, eb("serviceDate", ">=", sql<Date>`CURDATE()`)]);
          return base;
        })))
        .orderBy("serviceDate", "desc")
        .execute();
    });
  }

  @httpGet("/:id")
  public async get(@requestParam("id") id: string, req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const data = await this.repos.group.load(au.churchId, id);
      return this.repos.group.convertToModel(au.churchId, data);
    });
  }

  @httpGet("/")
  public async getAll(req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const data = req.query.archived === "1"
        ? await this.repos.group.loadArchived(au.churchId)
        : await this.repos.group.loadAll(au.churchId);
      return this.repos.group.convertAllToModel(au.churchId, data);
    });
  }

  // Custom POST implementation (slug generation)
  @httpPost("/")
  public async save(req: express.Request<{}, {}, Group[]>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.groups.edit)) return this.json({}, 401);
      else {
        if (!Array.isArray(req.body)) return this.json({ errors: ["Expected a list of groups"] }, 400);
        if (req.body.some((group) => !group?.slug && !group?.name)) return this.json({ errors: ["Group name is required"] }, 400);
        const promises: Promise<Group>[] = [];
        req.body.forEach((group) => {
          group.churchId = au.churchId;
          if (!group.slug) group.slug = SlugHelper.slugifyString(group.name);
          const isNew = !group.id;
          promises.push(
            this.repos.group.save(group).then(async (g) => {
              await WebhookDispatcher.emit(au.churchId, isNew ? "group.created" : "group.updated", g);
              return g;
            })
          );
        });
        const result = await Promise.all(promises);
        return this.repos.group.convertAllToModel(au.churchId, result);
      }
    });
  }

  // Custom DELETE implementation (ministry tag handling)
  @httpDelete("/:id")
  public async delete(@requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.groups.edit)) return this.json({}, 401);
      else {
        const group: Group = await this.repos.group.load(au.churchId, id);
        if (!group) return this.json({}, 404);
        if ((group.tags || "").indexOf("ministry") > -1) {
          const AllTeams = await this.repos.group.loadByTag(au.churchId, "team");
          const ministryTeams = ArrayHelper.getAll(AllTeams, "categoryName", id);
          const ids = ArrayHelper.getIds(ministryTeams, "id");
          await this.repos.group.delete(au.churchId, id);
          await this.repos.group.deleteByIds(au.churchId, ids);
          for (const deletedId of [id, ...ids]) await WebhookDispatcher.emit(au.churchId, "group.destroyed", { id: deletedId, churchId: au.churchId });
          return this.json({});
        } else {
          await this.repos.group.delete(au.churchId, id);
          await WebhookDispatcher.emit(au.churchId, "group.destroyed", { id, churchId: au.churchId });
          return this.json({});
        }
      }
    });
  }
}
