import { controller, httpGet, httpPost, httpDelete, requestParam } from "inversify-express-utils";
import express from "express";
import { DoingBaseController } from "./DoingBaseController.js";
import { Position } from "../models/index.js";
import { PlanAuth } from "../../../shared/helpers/index.js";

@controller("/doing/positions")
export class PositionController extends DoingBaseController {
  @httpGet("/ids")
  public async getByIds(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const idsString = req.query.ids;
      if (typeof idsString !== "string" || idsString === "") return this.json({ error: "ids is required" }, 400);
      const ids = idsString.split(",");
      return await this.repos.position.loadByIds(au.churchId, ids);
    });
  }

  @httpGet("/plan/ids")
  public async getByPlanIds(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const planIdsString = req.query.planIds;
      if (typeof planIdsString !== "string" || planIdsString === "") return this.json({ error: "planIds is required" }, 400);
      const planIds = planIdsString.split(",");
      return await this.repos.position.loadByPlanIds(au.churchId, planIds);
    });
  }

  @httpGet("/plan/:planId")
  public async getForPlan(@requestParam("planId") planId: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      return await this.repos.position.loadByPlanId(au.churchId, planId);
    });
  }

  @httpGet("/:id")
  public async get(@requestParam("id") id: string, req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const data = await this.repos.position.load(au.churchId, id);
      return this.repos.position.convertToModel(au.churchId, data);
    });
  }

  @httpPost("/")
  public async save(req: express.Request<{}, {}, Position[]>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      for (const item of req.body) {
        if (!await PlanAuth.canEditPlan(au, item.planId)) return this.json({}, 401);
        const existing: Position | null = item.id ? await this.repos.position.load(au.churchId, item.id) : null;
        if (existing && !await PlanAuth.canEditPlan(au, existing.planId)) return this.json({}, 401);
      }
      const promises: Promise<Position>[] = [];
      req.body.forEach((item) => { item.churchId = au.churchId; promises.push(this.repos.position.save(item)); });
      const result = await Promise.all(promises);
      return this.repos.position.convertAllToModel(au.churchId, result);
    });
  }

  @httpDelete("/:id")
  public async delete(@requestParam("id") id: string, req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!await PlanAuth.canEditPosition(au, id)) return this.json({}, 401);
      await this.repos.position.delete(au.churchId, id);
      return {};
    });
  }
}
