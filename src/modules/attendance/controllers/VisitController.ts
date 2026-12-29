import { DateHelper } from "../../../shared/helpers/DateHelper.js";
import { controller, httpPost, httpGet, requestParam, httpDelete } from "inversify-express-utils";
import express from "express";
import { AttendanceBaseController } from "./AttendanceBaseController.js";
import { Visit, VisitSession, Session } from "../models/index.js";
import { Permissions } from "../../../shared/helpers/index.js";
import { WebhookDispatcher } from "../../../shared/webhooks/index.js";
import { SecurityCodeHelper, CheckinGateHelper, CheckinTimeZoneHelper } from "../helpers/index.js";
import type { GateGroup, GateCount, GateIncoming, GateResult, GateServiceTime } from "../helpers/CheckinGateHelper.js";
import type { VisitRow } from "../repositories/VisitRepo.js";
import { getMembershipModuleGateway } from "../../../shared/modules/index.js";
import { CheckedInByHelper } from "../helpers/CheckedInByHelper.js";
import { PickupMatchHelper } from "../helpers/PickupMatchHelper.js";
import { CheckinPlanHelper } from "../helpers/CheckinPlanHelper.js";
import { withAttendanceTransaction } from "../db/transaction.js";

// 409 body returned when check-in gates reject a batch.
interface GateRejection {
  error: string;
  warning?: boolean;
  groups: GateResult["hard"];
}

@controller("/attendance/visits")
export class VisitController extends AttendanceBaseController {
  private async getSessionId(churchId: string, serviceTimeId: string, groupId: string, currentDate: Date) {
    let session: Session = await this.repos.session.loadByGroupServiceTimeDate(churchId, groupId, serviceTimeId, currentDate);
    if (session === null) {
      session = { churchId, groupId, serviceTimeId, sessionDate: currentDate };
      session = await this.repos.session.save(session);
      await WebhookDispatcher.emit(churchId, "session.created", session);
    }
    return session.id;
  }

  @httpGet("/checkin")
  public async getCheckin(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.attendance.view) && !au.checkAccess(Permissions.attendance.checkin) && !au.personId) return this.json({}, 401);
      else {
        const result: Visit[] = [];
        if (!req.query.serviceId || !req.query.peopleIds) return this.json({ error: "serviceId and peopleIds are required" }, 400);
        const serviceId = req.query.serviceId.toString();
        const peopleIdList = req.query.peopleIds.toString().split(",");

        const peopleIds: string[] = [];
        peopleIdList?.forEach((id) => peopleIds.push(id));

        if (!au.checkAccess(Permissions.attendance.view) && !au.checkAccess(Permissions.attendance.checkin) && !(await this.inOwnHousehold(au, peopleIds))) return this.json({}, 403);

        const days = await CheckinTimeZoneHelper.loadDays(au.churchId, this.repos.service);
        const today = days.today(serviceId);
        const lastDate = (await this.repos.visit.loadLastLoggedDate(au.churchId, serviceId, peopleIds, today)) ?? days.todayDate(serviceId);

        let visits: Visit[] =
          peopleIds.length === 0 ? [] : this.repos.visit.convertAllToModel(au.churchId, await this.repos.visit.loadByServiceDatePeopleIds(au.churchId, serviceId, lastDate, peopleIds));

        const visitIds: string[] = [];
        if (visits.length > 0) {
          visits?.forEach((v) => visitIds.push(v.id));
          const visitSessions: VisitSession[] = this.repos.visitSession.convertAllToModel(au.churchId, await this.repos.visitSession.loadByVisitIds(au.churchId, visitIds));
          if (visitSessions.length > 0) {
            const sessionIds: string[] = [];
            visitSessions.forEach((vs) => sessionIds.push(vs.sessionId));
            const sessions: Session[] = this.repos.session.convertAllToModel(au.churchId, await this.repos.session.loadByIds(au.churchId, sessionIds));
            visits?.forEach((v) => {
              v.visitSessions = [];
              visitSessions?.forEach((vs) => {
                if (vs.visitId === v.id) {
                  sessions?.forEach((s) => {
                    if (s.id === vs.sessionId) vs.session = s;
                  });
                  // A visitSession whose session row is missing (NULL or deleted sessionId) can't be re-posted to postCheckin.
                  if (vs.session) v.visitSessions.push(vs);
                }
              });
            });
            visits = this.onePerPerson(visits, today);
            result.push(...visits);
            await this.dropClosedTemplateSessions(au.churchId, visits, today);
          }

          // Ids are always dropped (postCheckin matches by person and session); only today's visits keep their security code.
          visits?.forEach((v) => {
            if (DateHelper.toMysqlDateOnly(v.visitDate) !== today) v.securityCode = null;
            // Clients treat a visit as today's for 24 hours from visitDate, so send the moment the day began at the church.
            v.visitDate = days.dayStart(v.visitDate, serviceId);
            v.id = null;
            v.visitSessions?.forEach((vs) => {
              vs.visitId = null;
              vs.id = null;
            });
          });
        }

        return result;
      }
    });
  }

  @httpPost("/checkin")
  public async postCheckin(req: express.Request<{}, {}, Visit[]>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.attendance.edit) && !au.checkAccess(Permissions.attendance.checkin) && !au.personId) return this.json({}, 401);
      else {
        if (!req.query.serviceId || !req.query.peopleIds || !Array.isArray(req.body)) return this.json({ error: "serviceId, peopleIds and a visit list are required" }, 400);
        const serviceId = req.query.serviceId.toString();
        const peopleIdList = req.query.peopleIds.toString().split(",");
        const peopleIds: string[] = [];
        peopleIdList.forEach((id) => peopleIds.push(id));

        const submittedPersonIds = [...peopleIds, ...req.body.map((v) => v.personId).filter(Boolean)];
        const isStaff = au.checkAccess(Permissions.attendance.edit) || au.checkAccess(Permissions.attendance.checkin);
        if (!isStaff && !(await this.inOwnHousehold(au, submittedPersonIds))) return this.json({}, 403);
        // Self check-in can't claim volunteer/guest status (it skews ratio gates) or attribute the check-in to someone else.
        if (!isStaff) req.body.forEach((v) => { if (v.checkinType !== "member") v.checkinType = undefined; v.checkedInById = au.personId; });
        // Kiosks record the adult who looked the household up; it must be a person in this church.
        else await CheckedInByHelper.keepChurchPeopleOnly(au.churchId, req.body);

        const checkDuplicates = req.query.checkDuplicates === "true";

        const days = await CheckinTimeZoneHelper.loadDays(au.churchId, this.repos.service);
        const currentDate = days.todayDate(serviceId);
        const existingVisits = await this.loadHouseholdVisits(au.churchId, serviceId, currentDate, peopleIds);

        if (checkDuplicates && existingVisits.length > 0) {
          return { duplicates: existingVisits.map(v => v.personId) };
        }

        const submittedVisits = [...req.body];
        if (submittedVisits.some((sv) => sv.visitSessions?.some((vs) => !vs.session?.serviceTimeId || !vs.session?.groupId))) return this.json({ error: "Each visit session needs a session with serviceTimeId and groupId" }, 400);
        // Re-check-ins keep their existing code; a fresh one would be returned to the client without ever being saved.
        // Only a code this batch's people already hold today is kept; anything else from the client is replaced.
        const existingCodes = new Set(existingVisits.map((v) => v.securityCode).filter(Boolean));
        let securityCode = submittedVisits.find((sv) => sv.securityCode && existingCodes.has(sv.securityCode))?.securityCode || "";
        if (!securityCode) {
          for (let attempt = 0; attempt < 5; attempt++) {
            securityCode = SecurityCodeHelper.generate();
            const clashes = await this.repos.visit.loadByCodeToday(au.churchId, securityCode, days);
            if (clashes.length === 0) break;
          }
        }

        const carried = new Set<VisitSession>();
        for (const sv of submittedVisits) {
          sv.churchId = au.churchId;
          sv.visitDate = currentDate;
          sv.checkinTime = new Date();
          sv.addedBy = au.id;
          // Saved visits are matched by person and session below, so client-supplied ids could only target other rows.
          sv.id = null;
          // A visit re-posted from an earlier week still has that week's pickup.
          sv.checkoutTime = sv.checkedOutBy = sv.checkedOutById = undefined;
          if (!existingCodes.has(sv.securityCode)) sv.securityCode = securityCode;
          // for..of, not forEach(async): unawaited assignments raced the save and wrote NULL sessionIds on first-session creation
          sv.visitSessions = sv.visitSessions || [];
          for (const vs of sv.visitSessions) {
            const sessionId = await this.getSessionId(au.churchId, vs.session.serviceTimeId, vs.session.groupId, currentDate);
            if (vs.sessionId === sessionId) carried.add(vs);
            vs.sessionId = sessionId;
            vs.churchId = au.churchId;
            vs.id = null;
          }
        }

        // Capacity + volunteer-ratio gates run BEFORE any save. Today's visits are re-posted with every check-in,
        // so sessions people already hold skip the check-in window gate.
        const { wanted, held } = CheckinPlanHelper.plan(existingVisits, submittedVisits, carried);
        const gateResponse = await this.evaluateGates(au.churchId, wanted, peopleIds, req.query.acknowledgeWarnings === "true", held, days.today(serviceId));
        if (gateResponse) return this.json(gateResponse.body, gateResponse.status);

        const saves = await withAttendanceTransaction(async () => {
          // Planned again from inside the transaction, so a pickup recorded since the first read stands.
          const plan = CheckinPlanHelper.plan(await this.loadHouseholdVisits(au.churchId, serviceId, currentDate, peopleIds), submittedVisits, carried);
          for (const { visit, added } of plan.saves) {
            await this.repos.visit.save(visit);
            for (const vs of added) {
              vs.visitId = visit.id;
              await this.repos.visitSession.save(vs);
            }
          }
          for (const id of plan.deleteVisitSessionIds) await this.repos.visitSession.delete(au.churchId, id);
          for (const id of plan.deleteVisitIds) await this.repos.visit.delete(au.churchId, id);
          return plan.saves;
        });
        // A visit that was only re-posted is not a new attendance.
        const existingIds = new Set(existingVisits.map((v) => v.id));
        for (const { visit, added } of saves) {
          if (added.length > 0 || !existingIds.has(visit.id)) await WebhookDispatcher.emit(au.churchId, "attendance.recorded", { ...visit, visitSessions: added });
        }

        const streaks = await this.repos.visit.loadConsecutiveWeekStreaks(au.churchId, peopleIds, currentDate);
        return { streaks, securityCode };
      }
    });
  }

  private async serviceRooms(church: string, service: string, today: string) {
    const times = (await this.repos.serviceTime.loadAll(church)).filter(t => t.serviceId === service);
    const links = await this.repos.groupServiceTime.loadByServiceTimeIds(church, times.map(t => t.id));
    const ids = [...new Set(links.map(l => l.groupId))];
    const [counts, groups] = await Promise.all([
      this.repos.visit.countActiveByGroupToday(church, ids, today),
      ids.length ? getMembershipModuleGateway().loadGroupsForCheckin(church, ids) : []
    ]);
    const rooms = groups.map(g => {
      const row = counts.find(c => c.groupId === g.id);
      return {
        id: g.id,
        name: g.name,
        capacity: g.capacity,
        closed: g.checkinClosed,
        volunteers: row?.volunteers ?? 0,
        total: row?.total ?? 0,
        minVolunteers: g.minVolunteers,
        volunteerRatio: g.volunteerRatio,
        times: links.filter(l => l.groupId === g.id).map(l => l.serviceTimeId)
      };
    });
    return { rooms, times: times.map(t => ({ id: t.id, name: t.name })) };
  }

  @httpGet("/availability")
  public async availability(req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.attendance.checkin) && !au.checkAccess(Permissions.attendance.edit)) return this.json({}, 403);
      const service = String(req.query.serviceId || "");
      if (!service) return this.json({}, 400);
      const days = await CheckinTimeZoneHelper.loadDays(au.churchId, this.repos.service);
      const { rooms } = await this.serviceRooms(au.churchId, service, days.today(service));
      return rooms.map(r => ({ id: r.id, closed: !!r.closed, full: r.capacity != null && r.total >= r.capacity }));
    });
  }

  @httpGet("/station")
  public async station(req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.attendance.edit) && !au.checkAccess(Permissions.attendance.view)) return this.json({}, 403);
      const service = String(req.query.serviceId || "");
      const today = (await CheckinTimeZoneHelper.loadDays(au.churchId, this.repos.service)).today(service);
      const date = String(req.query.date || today);
      if (!service || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return this.json({}, 400);
      const data = await this.serviceRooms(au.churchId, service, today);
      const visits = await this.repos.visit.stationVisits(au.churchId, service, date);
      // Stay below SQLite's bind limit on large services.
      for (let i = 0; i < visits.length; i += 250) await this.populateSessions(au.churchId, visits.slice(i, i + 250));
      return { ...data, visits, date, today };
    });
  }

  @httpPost("/correct")
  public async correct(req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.attendance.edit)) return this.json({}, 403);
      const { visitId, personId, from, to } = req.body || {};
      const types = ["member", "guest", "volunteer"];
      if (!visitId || !personId || !types.includes(from) || !types.includes(to) || from === to) return this.json({}, 400);
      const days = await CheckinTimeZoneHelper.loadDays(au.churchId, this.repos.service);
      const rows = await this.repos.visit.loadActiveTodayByPeople(au.churchId, [personId], days);
      if (!rows.some(v => v.id === visitId) || !await this.repos.visit.correctType(au.churchId, visitId, from, to)) return this.json({}, 409);
      return { corrected: true };
    });
  }

  @httpPost("/move")
  public async move(req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.attendance.edit)) return this.json({}, 403);
      const { personId, visitId, linkId, sessionId, groupId } = req.body || {};
      if (![personId, visitId, linkId, sessionId, groupId].every(id => typeof id === "string" && id)) return this.json({}, 400);
      const church = au.churchId;
      const days = await CheckinTimeZoneHelper.loadDays(church, this.repos.service);
      const visits = this.repos.visit.convertAllToModel(church, await this.repos.visit.loadActiveTodayByPeople(church, [personId], days));
      await this.populateSessions(church, visits);
      const visit = visits.find(v => v.id === visitId);
      const link = visit?.visitSessions?.find(v => v.id === linkId && v.sessionId === sessionId);
      const time = link?.session?.serviceTimeId;
      if (!time || link.session.groupId === groupId || visit.visitSessions.some(v => v.session?.serviceTimeId === time && v.session.groupId === groupId)) return this.json({}, 409);
      const choices = await this.repos.groupServiceTime.loadByServiceTimeIds(church, [time]);
      if (!choices.some(c => c.groupId === groupId)) return this.json({}, 400);
      // Only the destination adds a seat. Count all existing occupants, including siblings.
      const incoming = { ...visit, visitSessions: [{ session: { groupId, serviceTimeId: time } }] };
      // The new room's session is on the date of the one being left, which can be yesterday's after midnight.
      const date = DateHelper.fromDateOnly(DateHelper.toMysqlDateOnly(link.session.sessionDate) ?? days.today(visit.serviceId));
      const gate = await this.evaluateGates(church, [incoming], [], false, new Set(), DateHelper.toMysqlDateOnly(date));
      if (gate) return this.json(gate.body, gate.status);
      const to = await this.getSessionId(church, time, groupId, date);
      if (!await this.repos.visit.moveRoom(church, visitId, linkId, sessionId, to)) return this.json({}, 409);
      return { moved: true };
    });
  }

  @httpGet("/active")
  public async getActive(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.attendance.view) && !au.checkAccess(Permissions.attendance.checkin)) return this.json({}, 401);
      else {
        const peopleIds = (req.query.peopleIds?.toString() || "").split(",").map((id) => id.trim()).filter(Boolean);
        if (peopleIds.length === 0) return this.json({ error: "peopleIds is required" }, 400);
        const days = await CheckinTimeZoneHelper.loadDays(au.churchId, this.repos.service);
        const visits: Visit[] = this.repos.visit.convertAllToModel(au.churchId, await this.repos.visit.loadActiveTodayByPeople(au.churchId, peopleIds, days));
        await this.populateSessions(au.churchId, visits);
        return visits;
      }
    });
  }

  @httpGet("/code/:code")
  public async getByCode(@requestParam("code") code: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.attendance.view) && !au.checkAccess(Permissions.attendance.checkin)) return this.json({}, 401);
      else {
        const days = await CheckinTimeZoneHelper.loadDays(au.churchId, this.repos.service);
        const visits: Visit[] = this.repos.visit.convertAllToModel(au.churchId, await this.repos.visit.loadByCodeToday(au.churchId, code, days));
        await this.populateSessions(au.churchId, visits);
        return visits;
      }
    });
  }

  @httpPost("/checkout")
  public async checkout(req: express.Request<{}, {}, { visitIds: string[]; checkedOutBy?: string; checkedOutById?: string }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.attendance.edit) && !au.checkAccess(Permissions.attendance.checkin)) return this.json({}, 401);
      else {
        const { visitIds, checkedOutBy, checkedOutById } = req.body;
        if (!visitIds || visitIds.length === 0) return [];
        // The kiosk asks first, but its copy of the list can be out of date. Staff can still override, and that is recorded.
        if (!checkedOutBy?.startsWith("OVERRIDE: ")) {
          const leaving = await this.repos.visit.loadByIds(au.churchId, visitIds);
          const blocked = await getMembershipModuleGateway().loadNotAuthorizedPickups(au.churchId, [...new Set(leaving.map((v) => v.personId).filter(Boolean))]);
          // No name in the answer: kiosks log failed responses.
          if (PickupMatchHelper.isBlocked(checkedOutBy ?? "", checkedOutById, blocked)) return this.json({ error: "Not authorized for pickup", notAuthorized: true }, 409);
        }
        const source = au.apiName === "B1Station" ? "station" : "staff";
        const actor = checkedOutBy?.startsWith("OVERRIDE: ") ? checkedOutBy.slice(0, 210) + " [" + source + " " + au.id + "]" : checkedOutBy;
        await this.repos.visit.checkout(au.churchId, visitIds, actor, checkedOutById);
        const visits: Visit[] = this.repos.visit.convertAllToModel(au.churchId, await this.repos.visit.loadByIds(au.churchId, visitIds));
        for (const visit of visits) await WebhookDispatcher.emit(au.churchId, "attendance.checkout", visit);
        return visits;
      }
    });
  }

  @httpGet("/:id/guardians")
  public async getGuardians(@requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.attendance.checkin) && !au.checkAccess(Permissions.attendance.edit)) return this.json({}, 401);
      const visit = this.repos.visit.convertToModel(au.churchId, await this.repos.visit.load(au.churchId, id));
      if (!visit?.personId) return [];
      const adults = await getMembershipModuleGateway().loadHouseholdAdults(au.churchId, [visit.personId]);
      return adults.map((a) => ({ personId: a.personId, name: a.name, mobilePhone: a.mobilePhone }));
    });
  }

  @httpGet("/:id")
  public async get(@requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.attendance.view)) return this.json({}, 401);
      else {
        const visit = await this.repos.visit.load(au.churchId, id);
        if (!visit) return this.json({}, 404);
        return this.repos.visit.convertToModel(au.churchId, visit);
      }
    });
  }

  @httpGet("/")
  public async getAll(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.attendance.view)) return this.json({}, 401);
      else {
        let result: VisitRow[] = null;
        if (req.query.personId !== undefined) result = await this.repos.visit.loadForPerson(au.churchId, req.query.personId.toString());
        else result = await this.repos.visit.loadAll(au.churchId);
        return this.repos.visit.convertAllToModel(au.churchId, result);
      }
    });
  }

  @httpPost("/")
  public async save(req: express.Request<{}, {}, Visit[]>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.attendance.edit)) return this.json({}, 401);
      else {
        const promises: Promise<Visit>[] = [];
        await CheckedInByHelper.keepChurchPeopleOnly(au.churchId, req.body);
        req.body.forEach((visit) => {
          visit.churchId = au.churchId;
          promises.push(
            this.repos.visit.save(visit).then(async (saved) => {
              await WebhookDispatcher.emit(au.churchId, "attendance.recorded", saved);
              return saved;
            })
          );
        });
        const result = await Promise.all(promises);
        return this.repos.visit.convertAllToModel(au.churchId, result);
      }
    });
  }

  @httpDelete("/:id")
  public async delete(@requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.attendance.edit)) return this.json({}, 401);
      else {
        await this.repos.visit.delete(au.churchId, id);
        return this.json({});
      }
    });
  }

  // Self check-in callers (a personId but no staff perms) may only touch their own household —
  // keeps other families' securityCodes and attendance records unreachable.
  private async inOwnHousehold(au: { churchId: string; personId?: string }, personIds: string[]) {
    if (!au.personId || personIds.length === 0) return false;
    const household = await getMembershipModuleGateway().loadHouseholdPeople(au.churchId, [au.personId]);
    const allowed = new Set(household.map((p) => p.id));
    return personIds.every((id) => allowed.has(id));
  }

  // The household's visits for the service on that date, each with its session links.
  private async loadHouseholdVisits(churchId: string, serviceId: string, date: Date, peopleIds: string[]): Promise<Visit[]> {
    const visits: Visit[] = this.repos.visit.convertAllToModel(churchId, await this.repos.visit.loadByServiceDatePeopleIds(churchId, serviceId, date, peopleIds));
    if (visits.length === 0) return visits;
    const links: VisitSession[] = this.repos.visitSession.convertAllToModel(churchId, await this.repos.visitSession.loadByVisitIds(churchId, visits.map((v) => v.id)));
    visits.forEach((v) => (v.visitSessions = links.filter((vs) => vs.visitId === v.id)));
    return visits;
  }

  // Clients keep one visit per person, but someone picked up and checked in again has several. Today that is
  // the open one, or a picked-up one with no sessions, so nothing is preselected and checking in again means
  // choosing a room. An earlier date is a template and combines them, the later room winning per service time.
  private onePerPerson(visits: Visit[], today: string): Visit[] {
    const time = (v: Visit) => (v.checkinTime ? new Date(v.checkinTime).getTime() : 0);
    return [...new Set(visits.map((v) => v.personId))].map((personId) => {
      const all = visits.filter((v) => v.personId === personId).sort((a, b) => time(b) - time(a));
      const isToday = DateHelper.toMysqlDateOnly(all[0].visitDate) === today;
      const open = all.filter((v) => !v.checkoutTime);
      if (isToday && open.length === 0) return { ...all[0], visitSessions: [] };
      const [latest, ...earlier] = isToday ? open : all;
      const slot = (vs: VisitSession) => (isToday ? vs.sessionId : vs.session.serviceTimeId);
      const visitSessions = [...latest.visitSessions];
      earlier.forEach((v) => {
        const taken = new Set(visitSessions.map(slot));
        visitSessions.push(...v.visitSessions.filter((vs) => !taken.has(slot(vs))));
      });
      return { ...latest, visitSessions };
    });
  }

  private async populateSessions(churchId: string, visits: Visit[]) {
    if (visits.length === 0) return;
    const visitIds = visits.map((v) => v.id);
    const visitSessions: VisitSession[] = this.repos.visitSession.convertAllToModel(churchId, await this.repos.visitSession.loadByVisitIds(churchId, visitIds));
    const sessionIds = visitSessions.map((vs) => vs.sessionId);
    const sessions: Session[] = sessionIds.length === 0 ? [] : this.repos.session.convertAllToModel(churchId, await this.repos.session.loadByIds(churchId, sessionIds));
    visits.forEach((v) => {
      v.visitSessions = visitSessions.filter((vs) => vs.visitId === v.id);
      v.visitSessions.forEach((vs) => (vs.session = sessions.find((s) => s.id === vs.sessionId)));
    });
  }

  // Returns a {body,status} 409 payload when the batch must be rejected, else null.
  private async evaluateGates(churchId: string, submittedVisits: Visit[], batchPersonIds: string[], acknowledgeWarnings: boolean, heldSessions: Set<string>, today: string): Promise<{ body: GateRejection; status: number } | null> {
    const incoming: Record<string, GateIncoming> = {};
    const targetGroupIds = new Set<string>();
    const serviceTimeGroups: Record<string, Set<string>> = {};
    submittedVisits.forEach((sv) => {
      const isVolunteer = sv.checkinType === "volunteer";
      const isGuest = sv.checkinType === "guest";
      (sv.visitSessions || []).forEach((vs) => {
        const gid = vs.session?.groupId;
        if (!gid) return;
        targetGroupIds.add(gid);
        const stId = vs.session?.serviceTimeId;
        const held = heldSessions.has(sv.personId + "|" + vs.sessionId);
        if (stId && !held) (serviceTimeGroups[stId] ?? (serviceTimeGroups[stId] = new Set())).add(gid);
        const e = incoming[gid] ?? (incoming[gid] = { total: 0, volunteers: 0, guests: 0, nonVolunteers: 0, arrivals: 0 });
        e.total++;
        if (!held) e.arrivals++;
        if (isVolunteer) e.volunteers++;
        else e.nonVolunteers++;
        if (isGuest) e.guests++;
      });
    });
    if (targetGroupIds.size === 0) return null;

    const groupIds = [...targetGroupIds];
    const gateway = getMembershipModuleGateway();
    const [groupList, countRows, ratioSetting] = await Promise.all([
      gateway.loadGroupsForCheckin(churchId, groupIds),
      this.repos.visit.countActiveByGroupToday(churchId, groupIds, today, batchPersonIds),
      gateway.loadSetting(churchId, "ratioEnforcement")
    ]);

    const groups: Record<string, GateGroup> = {};
    groupList.forEach((g) => (groups[g.id] = g));

    const notOpen = await this.findClosedServiceTimeGroups(churchId, serviceTimeGroups, groups);
    if (notOpen.length > 0) return { body: { error: "notOpen", groups: notOpen }, status: 409 };

    const current: Record<string, GateCount> = {};
    countRows.forEach((r) => (current[r.groupId] = { total: r.total, volunteers: r.volunteers, guests: r.guests }));
    const ratioEnforcement = ratioSetting === "block" ? "block" : "warn";

    const { hard, warnings } = CheckinGateHelper.evaluate({ groups, current, incoming, ratioEnforcement });
    if (hard.length > 0) {
      const primary = hard.some((v) => v.reason === "capacity") ? "capacity" : "ratio";
      return { body: { error: primary, groups: hard }, status: 409 };
    }
    if (warnings.length > 0 && !acknowledgeWarnings) {
      return { body: { warning: true, error: "ratio", groups: warnings }, status: 409 };
    }
    return null;
  }

  // A visit from an earlier date is only a template for today's check-in. Drop its sessions for a
  // service time whose check-in is closed right now (e.g. last Wednesday's rehearsal on a Monday),
  // or for a group staff closed for check-in, or the submit would carry them and the whole batch
  // would be refused. Today's visits are held and kept whole.
  private async dropClosedTemplateSessions(churchId: string, visits: Visit[], today: string) {
    const templates = visits.filter((v) => DateHelper.toMysqlDateOnly(v.visitDate) !== today);
    const groupIds = [...new Set(templates.flatMap((v) => (v.visitSessions || []).map((vs) => vs.session?.groupId)).filter(Boolean))];
    if (groupIds.length > 0) {
      const groups = await getMembershipModuleGateway().loadGroupsForCheckin(churchId, groupIds);
      const closedGroups = new Set(groups.filter((g) => g.checkinClosed).map((g) => g.id));
      if (closedGroups.size > 0) templates.forEach((v) => (v.visitSessions = v.visitSessions.filter((vs) => !closedGroups.has(vs.session.groupId))));
    }
    const serviceTimeIds = [...new Set(templates.flatMap((v) => (v.visitSessions || []).map((vs) => vs.session?.serviceTimeId)).filter(Boolean))];
    if (serviceTimeIds.length === 0) return;
    const serviceTimes = (await this.repos.serviceTime.loadByIds(churchId, serviceTimeIds)) as (GateServiceTime & { id: string; serviceId?: string })[];
    const scheduled = serviceTimes.filter((st) => CheckinGateHelper.hasSchedule(st));
    if (scheduled.length === 0) return;
    const zoneFor = await CheckinTimeZoneHelper.load(churchId, this.repos.service);
    const now = new Date();
    const closed = new Set(scheduled.filter((st) => !CheckinGateHelper.isServiceTimeOpen(st, now, zoneFor(st))).map((st) => st.id));
    templates.forEach((v) => (v.visitSessions = v.visitSessions.filter((vs) => !closed.has(vs.session.serviceTimeId))));
  }

  // Groups being checked into a service time whose scheduled check-in window is not open right now.
  private async findClosedServiceTimeGroups(churchId: string, serviceTimeGroups: Record<string, Set<string>>, groups: Record<string, GateGroup>) {
    if (Object.keys(serviceTimeGroups).length === 0) return [];
    const serviceTimes = (await this.repos.serviceTime.loadByIds(churchId, Object.keys(serviceTimeGroups))) as (GateServiceTime & { id: string; serviceId?: string })[];
    const scheduled = serviceTimes.filter((st) => CheckinGateHelper.hasSchedule(st));
    if (scheduled.length === 0) return [];
    const zoneFor = await CheckinTimeZoneHelper.load(churchId, this.repos.service);
    const now = new Date();
    const result: { groupId: string; groupName: string; reason: "notOpen" }[] = [];
    scheduled.forEach((st) => {
      if (CheckinGateHelper.isServiceTimeOpen(st, now, zoneFor(st))) return;
      serviceTimeGroups[st.id].forEach((groupId) => {
        if (!result.some((r) => r.groupId === groupId)) result.push({ groupId, groupName: groups[groupId]?.name ?? "", reason: "notOpen" });
      });
    });
    return result;
  }
}
