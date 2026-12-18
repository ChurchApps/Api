import { engagementDates, summarizeEngagement } from "../helpers/Engagement.js";
import { participation } from "../repositories/EngagementRepo.js";
import { getMembershipModuleGateway } from "../../../shared/modules/MembershipModuleGateway.js";
import { getDoingModuleGateway } from "../../../shared/modules/DoingModuleGateway.js";
import { controller, httpGet } from "inversify-express-utils";
import express from "express";
import { AttendanceBaseController } from "./AttendanceBaseController.js";
import { Permissions } from "../../../shared/helpers/index.js";
import type { AttendanceRecordRow } from "../repositories/AttendanceRepo.js";
import { CheckedInByHelper } from "../helpers/CheckedInByHelper.js";

@controller("/attendance/attendancerecords")
export class AttendanceRecordController extends AttendanceBaseController {
  // Self-scoped: the signed-in member's own visits from the last 12 months.
  @httpGet("/my")
  public async my(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.personId) return this.json([], 401);
      const since = new Date();
      since.setFullYear(since.getFullYear() - 1);
      const data = await this.repos.attendance.loadForPerson(au.churchId, au.personId, since);
      return this.repos.attendance.convertAllToModel(au.churchId, data);
    });
  }

  @httpGet("/tree")
  public async tree(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const data = await this.repos.attendance.loadTree(au.churchId);
      return this.repos.attendance.convertAllToModel(au.churchId, data);
    });
  }

  @httpGet("/trend")
  public async trend(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.attendance.viewSummary)) return this.json({}, 401);
      else {
        const campusId = req.query.campusId === undefined ? "" : req.query.campusId.toString();
        const serviceId = req.query.serviceId === undefined ? "" : req.query.serviceId.toString();
        const serviceTimeId = req.query.serviceTimeId === undefined ? "" : req.query.serviceTimeId.toString();
        const groupId = req.query.groupId === undefined ? "" : req.query.groupId.toString();
        const data = await this.repos.attendance.loadTrend(au.churchId, campusId, serviceId, serviceTimeId, groupId);
        return data;
      }
    });
  }

  @httpGet("/groups")
  public async group(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.attendance.view)) return this.json({}, 401);
      else {
        const serviceId = req.query.serviceId === undefined ? "" : req.query.serviceId.toString();
        const week = req.query.week === undefined ? new Date() : Date.parse(req.query.week.toString());
        const data = await this.repos.attendance.loadGroups(au.churchId, serviceId, new Date(week));
        return data;
      }
    });
  }

  @httpGet("/groupsummary")
  public async groupSummary(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.attendance.viewSummary)) return this.json({}, 401);
      const weeks = Math.max(parseInt(req.query.weeks?.toString() || "", 10) || 13, 1);
      const rows = await this.repos.attendance.loadGroupSummary(au.churchId, weeks);
      return rows.map((r) => ({
        groupId: r.groupId,
        sessionCount: Number(r.sessionCount),
        totalVisits: Number(r.totalVisits),
        averageAttendance: Number(r.sessionCount) > 0 ? Math.round((Number(r.totalVisits) / Number(r.sessionCount)) * 10) / 10 : 0,
        lastSessionDate: r.lastSessionDate
      }));
    });
  }

  @httpGet("/sessionStatus")
  public async sessionStatus(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.attendance.view)) return this.json({}, 401);
      const serviceTimeId = req.query.serviceTimeId?.toString() || "";
      const date = req.query.date?.toString() || "";
      if (!serviceTimeId || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return this.json({ error: "serviceTimeId and date (YYYY-MM-DD) are required" }, 400);
      const rows = await this.repos.attendance.loadSessionStatus(au.churchId, serviceTimeId, date);
      return rows.map((r) => ({ groupId: r.groupId, sessionId: r.sessionId || null, attendanceCount: Number(r.attendanceCount) }));
    });
  }

  @httpGet("/engagement")
  public async engagement(req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.attendance.view) || !au.checkAccess(Permissions.people.view)) return this.json({}, 403);
      const dates = engagementDates(req.query.start, req.query.end);
      if (!dates) return this.json({ error: "Choose a valid range of 1 to 366 days" }, 400);
      const [directory, activity, volunteers] = await Promise.all([
        getMembershipModuleGateway().engagementDirectory(au.churchId),
        participation(au.churchId, dates.previous, dates.start, dates.until),
        au.checkAccess(Permissions.plans.edit) ? getDoingModuleGateway().acceptedVolunteers(au.churchId, dates.previous, dates.start, dates.until) : null
      ]);
      return summarizeEngagement(dates, directory, activity, volunteers);
    });
  }

  @httpGet("/search")
  public async search(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.attendance.view)) return this.json({}, 401);
      else {
        let result = null;
        const campusId = req.query.campusId === undefined ? "" : req.query.campusId.toString();
        const serviceId = req.query.serviceId === undefined ? "" : req.query.serviceId.toString();
        const serviceTimeId = req.query.serviceTimeId === undefined ? "" : req.query.serviceTimeId.toString();
        const groupId = req.query.groupId === undefined ? "" : req.query.groupId.toString();
        const startDate = new Date(req.query.startDate?.toString() || "");
        const endDate = new Date(req.query.endDate?.toString() || "");
        if (isNaN(startDate.getTime()) || isNaN(endDate.getTime())) return this.json({ error: "startDate and endDate are required" }, 400);

        if (campusId !== "") {
          result = await this.repos.attendance.loadByCampusId(au.churchId, campusId, startDate, endDate);
        } else if (serviceId !== "") {
          result = await this.repos.attendance.loadByServiceId(au.churchId, serviceId, startDate, endDate);
        } else if (serviceTimeId !== "") {
          result = await this.repos.attendance.loadByServiceTimeId(au.churchId, serviceTimeId, startDate, endDate);
        } else if (groupId !== "") {
          result = await this.repos.attendance.loadByGroupId(au.churchId, groupId, startDate, endDate);
        } else {
          result = await this.repos.visit.loadAllByDate(au.churchId, startDate, endDate);
        }

        return result;
      }
    });
  }

  @httpGet("/")
  public async load(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const personId = req.query.personId === undefined ? "" : req.query.personId.toString();
      if (personId === "") return this.json({ error: "personId is required" }, 400);
      if (!au.checkAccess(Permissions.attendance.view)) return this.json({}, 401);
      const result: AttendanceRecordRow[] = await this.repos.attendance.loadForPerson(au.churchId, personId);
      const records = this.repos.attendance.convertAllToModel(au.churchId, result);
      if (records) await CheckedInByHelper.attachNames(au.churchId, records);
      return records;
    });
  }
}
