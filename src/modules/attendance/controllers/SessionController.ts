import { controller, httpGet, httpPost, httpDelete, requestParam } from "inversify-express-utils";
import express from "express";
import { AttendanceBaseController } from "./AttendanceBaseController.js";
import { Permissions } from "../../../shared/helpers/index.js";
import { WebhookDispatcher } from "../../../shared/webhooks/index.js";
import { Session } from "../models/index.js";

@controller("/attendance/sessions")
export class SessionController extends AttendanceBaseController {

  @httpGet("/:id")
  public async get(@requestParam("id") id: string, req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.attendance.view)) return this.json({}, 401);
      const data = await this.repos.session.load(au.churchId, id);
      return this.repos.session.convertToModel(au.churchId, data);
    });
  }

  @httpGet("/")
  public async getAll(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const groupId = req.query.groupId?.toString();
      // Members read their own group's meetings (date, notes, present count) on the group page.
      const isGroupMember = groupId && (au.leaderGroupIds?.includes(groupId) || au.groupIds?.includes(groupId));
      if (!au.checkAccess(Permissions.attendance.view) && !isGroupMember) return this.json({}, 401);
      else {
        let result: Session[];
        const serviceTimeId = req.query.serviceTimeId?.toString();
        const date = req.query.date?.toString();
        if (groupId === undefined && serviceTimeId && date) {
          if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return this.json({ error: "date must be YYYY-MM-DD" }, 400);
          result = await this.repos.session.loadByServiceTimeDate(au.churchId, serviceTimeId, date);
        } else if (groupId === undefined) result = await this.repos.session.loadAll(au.churchId);
        else {
          result = await this.repos.session.loadByGroupIdWithNames(au.churchId, groupId);
        }
        return this.repos.session.convertAllToModel(au.churchId, result);
      }
    });
  }

  @httpPost("/")
  public async save(req: express.Request<{}, {}, Session[]>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      // Check if user is a leader of any of the groups being saved
      const sessions = req.body;
      const leads = (gid?: string) => !!gid && !!au.leaderGroupIds?.includes(gid);
      let isGroupLeader = sessions.length > 0 && sessions.every(s => leads(s.groupId));
      for (const s of sessions) {
        if (!isGroupLeader || !s.id) continue;
        const existing = await this.repos.session.load(au.churchId, s.id);
        if (existing && !leads(existing.groupId)) isGroupLeader = false;
      }

      if (!au.checkAccess(Permissions.attendance.edit) && !isGroupLeader) return this.json({}, 401);
      else {
        const promises: Promise<Session>[] = [];
        sessions.forEach((session) => {
          session.churchId = au.churchId;
          const isNew = !session.id;
          promises.push(
            this.repos.session.save(session).then(async (saved) => {
              if (isNew) await WebhookDispatcher.emit(au.churchId, "session.created", saved);
              return saved;
            })
          );
        });
        const result = await Promise.all(promises);
        return this.repos.session.convertAllToModel(au.churchId, result);
      }
    });
  }

  @httpDelete("/:id")
  public async delete(@requestParam("id") id: string, req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.attendance.edit)) return this.json({}, 401);
      await this.repos.session.delete(au.churchId, id);
      return {};
    });
  }
}
