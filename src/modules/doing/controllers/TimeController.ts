import { controller, httpPost, httpGet, requestParam, httpDelete } from "inversify-express-utils";
import express from "express";
import { DoingBaseController } from "./DoingBaseController.js";
import { Time } from "../models/index.js";
import { PlanAuth } from "../../../shared/helpers/index.js";

@controller("/doing/times")
export class TimeController extends DoingBaseController {
  @httpGet("/plans")
  public async getByIds(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const idsString = req.query.planIds as string;
      const planIds = idsString.split(",");
      return await this.repos.time.loadByPlanIds(au.churchId, planIds);
    });
  }

  // startDate and endDate (ISO timestamps) narrow this to the times overlapping that range. Without them it is the whole history.
  @httpGet("/all")
  public async getAll(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (req.query.startDate !== undefined || req.query.endDate !== undefined) {
        const start = new Date(req.query.startDate?.toString() ?? "");
        const end = new Date(req.query.endDate?.toString() ?? "");
        if (isNaN(start.getTime()) || isNaN(end.getTime())) return this.json({ error: "startDate and endDate must both be dates" }, 400);
        return await this.repos.time.loadOverlapping(au.churchId, start, end);
      }
      return await this.repos.time.loadAll(au.churchId);
    });
  }

  @httpGet("/:id")
  public async get(@requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      return await this.repos.time.load(au.churchId, id);
    });
  }

  @httpGet("/plan/:planId")
  public async getForPlan(@requestParam("planId") planId: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      return await this.repos.time.loadByPlanId(au.churchId, planId);
    });
  }

  @httpPost("/")
  public async save(req: express.Request<{}, {}, Time[]>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      for (const time of req.body) {
        if (!await PlanAuth.canEditPlan(au, time.planId)) return this.json({}, 401);
        const existing: Time | null = time.id ? await this.repos.time.load(au.churchId, time.id) : null;
        if (existing && !await PlanAuth.canEditPlan(au, existing.planId)) return this.json({}, 401);
      }
      const promises: Promise<Time>[] = [];
      req.body.forEach((time) => {
        time.churchId = au.churchId;
        promises.push(this.repos.time.save(time));
      });
      const result = await Promise.all(promises);
      return result;
    });
  }

  @httpDelete("/:id")
  public async delete(@requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const time: Time | null = await this.repos.time.load(au.churchId, id);
      if (!await PlanAuth.canEditPlan(au, time?.planId)) return this.json({}, 401);
      await this.repos.planItemTime.deleteByTimeId(au.churchId, id);
      await this.repos.time.delete(au.churchId, id);
      return {};
    });
  }
}
