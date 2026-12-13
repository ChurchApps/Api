import { controller, httpPost, httpGet, requestParam, httpDelete } from "inversify-express-utils";
import express from "express";
import { DoingBaseController } from "./DoingBaseController.js";
import { PlanItem } from "../models/index.js";
import { PlanAuth, Permissions } from "../../../shared/helpers/index.js";
import { PlanHelper } from "../helpers/PlanHelper.js";
import { AuthenticatedUser } from "@churchapps/apihelper";

@controller("/doing/planItems")
export class PlanItemController extends DoingBaseController {
  @httpGet("/ids")
  public async getByIds(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const idsString = typeof req.query.ids === "string" ? req.query.ids : req.query.ids ? String(req.query.ids) : "";
      if (!idsString) return this.json({ error: "Missing required parameter: ids" });
      const ids = idsString.split(",");
      return await this.repos.planItem.loadByIds(au.churchId, ids);
    });
  }

  // Declared before "/:id" so the id route does not swallow it.
  @httpGet("/songs")
  public async getSongsByDateRange(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.plans.edit) && !au.checkAccess(Permissions.content.edit)) return this.json({}, 401);
      const { startDate, endDate } = req.query as Record<string, string | undefined>;
      const isDate = (d?: string) => !!d && /^\d{4}-\d{2}-\d{2}$/.test(d);
      if (!isDate(startDate) || !isDate(endDate)) return this.json({ error: "startDate and endDate are required (YYYY-MM-DD)" }, 400);
      return await this.repos.planItem.loadSongsByDateRange(au.churchId, startDate!, endDate!);
    });
  }

  @httpGet("/:id")
  public async get(@requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      return await this.repos.planItem.load(au.churchId, id);
    });
  }

  @httpGet("/presenter/:churchId/:planId")
  public async getForPresenter(@requestParam("churchId") churchId: string, @requestParam("planId") planId: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      const result = (await this.repos.planItem.loadForPlan(churchId, planId)) as PlanItem[];
      const tree = this.buildTree(result, null);
      // Stays anonymous for presenters; a Plans editor of this church additionally gets assignee names on positioned items.
      let au: AuthenticatedUser | null = null;
      try { au = this.authUser(); } catch { au = null; }
      if (au?.churchId === churchId && au.checkAccess(Permissions.plans.edit)) await PlanHelper.attachAssignees(churchId, planId, tree, this.repos);
      return tree;
    });
  }

  @httpGet("/plan/:planId")
  public async getByPlan(@requestParam("planId") planId: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const result = (await this.repos.planItem.loadForPlan(au.churchId, planId)) as PlanItem[];
      return this.buildTree(result, null);
    });
  }

  @httpPost("/sort")
  public async sort(req: express.Request<{}, {}, PlanItem>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!await PlanAuth.canEditPlan(au, req.body.planId)) return this.json({}, 401);
      if (!await this.canEditExisting(au, req.body.id)) return this.json({}, 401);
      await this.repos.planItem.save({ ...req.body, churchId: au.churchId });

      const items = (await this.repos.planItem.loadForPlan(au.churchId, req.body.planId || "")) as PlanItem[];
      const filtered = items.filter((i: PlanItem) => i.parentId === req.body.parentId || "");
      filtered.sort((a: PlanItem, b: PlanItem) => (a.sort || 0) - (b.sort || 0));
      for (let i = 0; i < filtered.length; i++) {
        filtered[i].sort = i + 1;
        await this.repos.planItem.save(filtered[i]);
      }
      await this.clearLessonTrimWarnings(au.churchId, [req.body.planId]);
      return [];
    });
  }

  private async canEditExisting(au: AuthenticatedUser, id?: string): Promise<boolean> {
    if (!id) return true;
    const existing = (await this.repos.planItem.load(au.churchId, id)) as PlanItem;
    return !existing || await PlanAuth.canEditPlan(au, existing.planId);
  }

  @httpPost("/")
  public async save(req: express.Request<{}, {}, PlanItem[]>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!Array.isArray(req.body)) return this.json({ error: "Expected an array of plan items" }, 400);
      for (const planItem of req.body) {
        if (!await PlanAuth.canEditPlan(au, planItem.planId)) return this.json({}, 401);
        if (!await this.canEditExisting(au, planItem.id)) return this.json({}, 401);
      }
      const promises: Promise<PlanItem>[] = [];
      req.body.forEach((planItem) => {
        planItem.churchId = au.churchId;
        promises.push(this.repos.planItem.save(planItem));
      });
      const result = await Promise.all(promises);
      await this.clearLessonTrimWarnings(au.churchId, req.body.map((pi) => pi.planId));
      return result;
    });
  }

  @httpDelete("/:id")
  public async delete(@requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const planItem: PlanItem | null = await this.repos.planItem.load(au.churchId, id);
      if (!planItem) return {};
      if (!await PlanAuth.canEditPlan(au, planItem?.planId)) return this.json({}, 401);

      // Cascade to descendants so deleting a section doesn't orphan its children.
      const allItems = (await this.repos.planItem.loadForPlan(au.churchId, planItem.planId || "")) as PlanItem[];
      const idsToDelete: string[] = [];
      const collect = (parentId: string) => {
        idsToDelete.push(parentId);
        for (const child of allItems) {
          if (child.parentId === parentId && child.id) collect(child.id);
        }
      };
      collect(id);

      for (const itemId of idsToDelete) {
        await this.repos.planItemTime.deleteByPlanItemId(au.churchId, itemId);
        await this.repos.planItem.delete(au.churchId, itemId);
      }
      await this.clearLessonTrimWarnings(au.churchId, [planItem.planId]);
      return {};
    });
  }

  // Someone editing the order of service has seen it, so a lesson trim warning on the plan is resolved.
  private async clearLessonTrimWarnings(churchId: string, planIds: (string | undefined)[]) {
    for (const planId of [...new Set(planIds.filter(Boolean))]) await this.repos.plan.updateLessonTrimWarning(churchId, planId!, null);
  }

  private buildTree(planItems: PlanItem[], parentId: string | null): PlanItem[] {
    const result: PlanItem[] = [];
    planItems.forEach((pi) => {
      if (pi.parentId === parentId) {
        pi.children = this.buildTree(planItems, pi.id || "");
        result.push(pi);
      }
    });
    return result;
  }
}
