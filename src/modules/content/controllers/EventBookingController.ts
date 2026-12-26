import { controller, httpPost, httpGet, requestParam, httpDelete } from "inversify-express-utils";
import express from "express";
import { AuthenticatedUser } from "@churchapps/apihelper";
import { ContentBaseController } from "./ContentBaseController.js";
import { CuratedEvent, EventBooking } from "../models/index.js";
import { Permissions } from "../helpers/index.js";
import { ApprovalHelper } from "../helpers/ApprovalHelper.js";
import { Conflict, ConflictHelper } from "../helpers/ConflictHelper.js";
import { getMembershipModuleGateway } from "../../../shared/modules/index.js";
import { decisionMessage } from "../helpers/DecisionMessage.js";
import { NotificationService } from "../../../shared/helpers/NotificationService.js";

interface ApproveBody {
  publish?: boolean;
  curatedCalendarId?: string;
}

interface RejectBody {
  reason?: string;
}

// Row shape from eventBooking.loadPending / loadResolved: the booking joined with its event, room and resource.
interface ApprovalBookingRow extends EventBooking {
  eventTitle?: string;
  eventStart?: Date;
  eventEnd?: Date;
  eventRecurrenceRule?: string;
  roomName?: string;
  roomApprovalGroupId?: string;
  resourceName?: string;
  resourceApprovalGroupId?: string;
  conflicts?: Conflict[];
}

@controller("/content/eventBookings")
export class EventBookingController extends ContentBaseController {
  protected override readonly requiresChurch = true;

  @httpGet("/event/:eventId")
  public async getForEvent(@requestParam("eventId") eventId: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      return await this.repos.eventBooking.loadForEvent(au.churchId, eventId);
    });
  }

  @httpGet("/calendar")
  public async getCalendar(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const start = req.query.startTime ? new Date(req.query.startTime.toString()) : new Date();
      const end = req.query.endTime ? new Date(req.query.endTime.toString()) : new Date(start.getFullYear() + 1, start.getMonth(), start.getDate());
      const roomId = req.query.roomId?.toString();
      const resourceId = req.query.resourceId?.toString();
      return await this.repos.eventBooking.loadForCalendar(au.churchId, start, end, roomId, resourceId);
    });
  }

  // Approvals inbox. Conflict resolvers (or content editors) see everything;
  // approval-group members see the requests routed to their groups.
  @httpGet("/pending")
  public async getPending(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      let pending: ApprovalBookingRow[] = await this.repos.eventBooking.loadPending(au.churchId);
      if (!this.canResolve(au)) {
        const groupIds = await this.loadRequesterGroupIds(au.churchId, au.personId);
        pending = pending.filter((row) => groupIds.includes(row.roomId ? row.roomApprovalGroupId : row.resourceApprovalGroupId));
      }
      const timeZone = (await getMembershipModuleGateway().loadChurch(au.churchId))?.timeZone;
      for (const row of pending) row.conflicts = await this.computeConflicts(au.churchId, row, timeZone);
      return pending;
    });
  }

  // Approvals history: decided requests, scoped the same way as /pending.
  @httpGet("/resolved")
  public async getResolved(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      let resolved: ApprovalBookingRow[] = await this.repos.eventBooking.loadResolved(au.churchId);
      if (!this.canResolve(au)) {
        const groupIds = await this.loadRequesterGroupIds(au.churchId, au.personId);
        resolved = resolved.filter((row) => groupIds.includes(row.roomId ? row.roomApprovalGroupId : row.resourceApprovalGroupId));
      }
      return resolved;
    });
  }

  @httpPost("/")
  public async save(req: express.Request<{}, {}, EventBooking[]>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const requesterGroupIds = await this.loadRequesterGroupIds(au.churchId, au.personId);
      const isResolver = this.canResolve(au);
      const result: EventBooking[] = [];
      for (const booking of req.body) {
        booking.churchId = au.churchId;
        // Approval follows the room or the resource, so one booking can't hold both.
        if (booking.roomId && booking.resourceId) return this.json({ error: "Book a room or a resource, not both" }, 400);
        const existing = booking.id ? await this.repos.eventBooking.load(au.churchId, booking.id) : null;
        if (booking.id && !existing) return this.json({}, 404);
        if (!isResolver) {
          if (!(await this.leadsEvent(au, booking.eventId))) return this.json({}, 401);
          if (existing && existing.eventId !== booking.eventId && !(await this.leadsEvent(au, existing.eventId))) return this.json({}, 401);
        }
        if (!existing) {
          booking.requestedBy = au.personId;
          booking.requestedDate = new Date();
          booking.quantity = booking.quantity || 1;
          const approvalGroupId = await this.getApprovalGroupId(au.churchId, booking);
          booking.status = ApprovalHelper.determineStatus(approvalGroupId, requesterGroupIds);
        } else if (!isResolver) {
          booking.requestedBy = existing.requestedBy;
          booking.requestedDate = existing.requestedDate;
          booking.resolvedBy = existing.resolvedBy;
          booking.resolvedDate = existing.resolvedDate;
          booking.quantity = booking.quantity || 1;
          const target = booking.roomId !== existing.roomId || booking.resourceId !== existing.resourceId || Number(booking.quantity) !== Number(existing.quantity || 1)
            || this.timesChanged(existing, booking);
          if (target) {
            const approvalGroupId = await this.getApprovalGroupId(au.churchId, booking);
            booking.status = ApprovalHelper.determineStatus(approvalGroupId, requesterGroupIds);
          } else booking.status = existing.status;
        }
        result.push(await this.repos.eventBooking.save(booking));
      }
      return result;
    });
  }

  // authz-exempt: gated by resolveBooking(...) → canResolve(au)/approval-group membership
  @httpPost("/:id/approve")
  public async approve(@requestParam("id") id: string, req: express.Request<{}, {}, ApproveBody>, res: express.Response): Promise<unknown> {
    return this.resolveBooking(req, res, id, "approved", req.body);
  }

  // authz-exempt: gated by resolveBooking(...) → canResolve(au)/approval-group membership
  @httpPost("/:id/reject")
  public async reject(@requestParam("id") id: string, req: express.Request<{}, {}, RejectBody>, res: express.Response): Promise<unknown> {
    return this.resolveBooking(req, res, id, "rejected", undefined, req.body?.reason);
  }

  @httpDelete("/:id")
  public async delete(@requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const booking = await this.repos.eventBooking.load(au.churchId, id);
      if (!booking) return this.json({}, 404);
      if (!au.checkAccess(Permissions.content.edit) && booking.requestedBy !== au.personId) return this.json({}, 401);
      await this.repos.eventBooking.delete(au.churchId, id);
      return this.json({});
    });
  }

  private resolveBooking(req: express.Request, res: express.Response, id: string, status: "approved" | "rejected", body?: ApproveBody, reason?: string) {
    return this.actionWrapper(req, res, async (au) => {
      const booking = await this.repos.eventBooking.load(au.churchId, id);
      if (!booking) return this.json({}, 404);
      if (!this.canResolve(au)) {
        const approvalGroupId = await this.getApprovalGroupId(au.churchId, booking);
        const groupIds = await this.loadRequesterGroupIds(au.churchId, au.personId);
        if (!approvalGroupId || !groupIds.includes(approvalGroupId)) return this.json({}, 401);
      }
      // #1116: optionally publish the booking's event while approving, mirroring EventController.resolveEvent.
      const publish = status === "approved" && !!body?.publish;
      const curatedCalendarId = publish ? body?.curatedCalendarId : undefined;
      if (publish && !this.canResolve(au)) return this.json({}, 401);
      if (curatedCalendarId) {
        if (!au.checkAccess(Permissions.content.edit)) return this.json({}, 401);
        if (!(await this.repos.curatedCalendar.load(au.churchId, curatedCalendarId))) return this.json({}, 400);
      }
      booking.status = status;
      booking.resolvedBy = au.personId;
      booking.resolvedDate = new Date();
      const result = await this.repos.eventBooking.save(booking);
      if (publish) await this.publishEvent(au.churchId, booking.eventId, curatedCalendarId);
      await this.notifyRequester(au.churchId, booking, status, reason);
      return result;
    });
  }

  // Idempotent: several bookings on one event may each be approved with publish checked.
  private async publishEvent(churchId: string, eventId: string, curatedCalendarId?: string) {
    const event = await this.repos.event.load(churchId, eventId);
    if (!event) return;
    if (event.visibility !== "public") {
      event.visibility = "public";
      await this.repos.event.save(event);
    }
    if (!curatedCalendarId) return;
    const existing: CuratedEvent[] = await this.repos.curatedEvent.loadByCuratedCalendarId(churchId, curatedCalendarId);
    const alreadyListed = existing.some((ce) => ce.eventId === eventId || (!ce.eventId && ce.groupId === event.groupId));
    if (!alreadyListed) await this.repos.curatedEvent.save({ churchId, curatedCalendarId, groupId: event.groupId, eventId });
  }

  private async leadsEvent(au: AuthenticatedUser, eventId: string): Promise<boolean> {
    if (!eventId) return false;
    const event = await this.repos.event.load(au.churchId, eventId);
    return !!event?.groupId && !!au.leaderGroupIds?.includes(event.groupId);
  }

  // An approval covers the hours it was given for.
  private timesChanged(existing: EventBooking, booking: EventBooking): boolean {
    const time = (value: Date | undefined) => (value ? new Date(value).getTime() : 0);
    return time(booking.startTime) !== time(existing.startTime) || time(booking.endTime) !== time(existing.endTime)
      || Number(booking.setupMinutes || 0) !== Number(existing.setupMinutes || 0) || Number(booking.teardownMinutes || 0) !== Number(existing.teardownMinutes || 0);
  }

  private canResolve(au: AuthenticatedUser): boolean {
    return au.checkAccess(Permissions.content.edit) || au.checkAccess(Permissions.calendars.admin);
  }

  private async loadRequesterGroupIds(churchId: string, personId: string): Promise<string[]> {
    if (!personId) return [];
    const members = await getMembershipModuleGateway().loadGroupMembersForPerson(churchId, personId);
    return members.map((m) => m.groupId);
  }

  private async getApprovalGroupId(churchId: string, booking: EventBooking): Promise<string | undefined> {
    if (booking.roomId) return (await this.repos.room.load(churchId, booking.roomId))?.approvalGroupId;
    if (booking.resourceId) return (await this.repos.resource.load(churchId, booking.resourceId))?.approvalGroupId;
    return undefined;
  }

  private async notifyRequester(churchId: string, booking: EventBooking, status: string, reason?: string) {
    if (!booking.requestedBy) return;
    try {
      const target = booking.roomId ? (await this.repos.room.load(churchId, booking.roomId))?.name : (await this.repos.resource.load(churchId, booking.resourceId))?.name;
      const event = await this.repos.event.load(churchId, booking.eventId);
      const message = decisionMessage(`Your request for ${target || "a room/resource"} for "${event?.title || "an event"}" was ${status}`, reason);
      await NotificationService.createNotifications([booking.requestedBy], churchId, "eventBooking", booking.id, message, "/mobile/myRequests");
    } catch (e) {
      console.error("[EventBookingController] Failed to notify requester:", e);
    }
  }

  // Conflicts surfaced on each pending row so the inbox can flag double-bookings before approval.
  // timeZone is loaded once by the caller and threaded in to avoid a per-row church lookup.
  private async computeConflicts(churchId: string, row: ApprovalBookingRow, timeZone?: string) {
    const { windowStart, windowEnd } = ConflictHelper.computeWindow(row.eventStart);
    const roomIds = row.roomId ? [row.roomId] : [];
    const resources = row.resourceId ? [{ resourceId: row.resourceId, quantity: row.quantity || 1 }] : [];

    return ConflictHelper.findConflicts(
      {
        eventId: row.eventId,
        start: row.eventStart,
        end: row.eventEnd,
        recurrenceRule: row.eventRecurrenceRule,
        setupMinutes: row.setupMinutes,
        teardownMinutes: row.teardownMinutes,
        startTime: row.startTime,
        endTime: row.endTime,
        roomIds,
        resources
      },
      {
        windowStart,
        windowEnd,
        roomBookings: await this.repos.eventBooking.loadActiveForRooms(churchId, roomIds, row.eventId),
        resourceBookings: await this.repos.eventBooking.loadActiveForResources(churchId, resources.map((r) => r.resourceId), row.eventId),
        rooms: row.roomId ? await this.repos.room.loadByIds(churchId, roomIds) : [],
        resources: row.resourceId ? await this.repos.resource.loadByIds(churchId, [row.resourceId]) : [],
        blockouts: await this.repos.calendarBlockout.loadOverlapping(churchId, windowStart, windowEnd),
        timeZone
      }
    );
  }
}
