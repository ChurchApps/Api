import { controller, httpPost, httpGet, requestParam, httpDelete } from "inversify-express-utils";
import express from "express";
import { AuthenticatedUser } from "@churchapps/apihelper";
import * as ics from "ics";
import { ContentBaseController } from "./ContentBaseController.js";
import { Event, EventBooking } from "../models/index.js";
import { CalendarHelper, HolidayHelper, Permissions } from "../helpers/index.js";
import { ChurchCurrencyHelper } from "../helpers/ChurchCurrencyHelper.js";
import { ApprovalHelper } from "../helpers/ApprovalHelper.js";
import { ConflictHelper, ProposedBooking } from "../helpers/ConflictHelper.js";
import { IcsHelper } from "../helpers/IcsHelper.js";
import { EventRequestNotifier } from "../helpers/EventRequestNotifier.js";
import { CalendarFeedTokenHelper } from "../helpers/CalendarFeedTokenHelper.js";
import { WebhookDispatcher } from "../../../shared/webhooks/index.js";
import { getMembershipModuleGateway } from "../../../shared/modules/index.js";
import { decisionMessage } from "../helpers/DecisionMessage.js";
import { NotificationService } from "../../../shared/helpers/NotificationService.js";

// Body of POST /request. Client-supplied, so fields are validated before use.
interface EventRequestBody {
  groupId?: string;
  title?: string;
  description?: string;
  location?: string;
  start?: string;
  end?: string;
  allDay?: boolean;
  recurrenceRule?: string;
  roomIds?: string[];
  resources?: { resourceId: string; quantity: number }[];
}

@controller("/content/events")
export class EventController extends ContentBaseController {
  @httpGet("/timeline/group/:groupId")
  public async getPostsForGroup(@requestParam("groupId") groupId: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const eventIds = req.query.eventIds ? req.query.eventIds.toString().split(",") : [];
      const result = await this.repos.event.loadTimelineGroup(au.churchId, groupId, au.groupIds || [], eventIds);
      await CalendarHelper.addExceptionDates(result, this.repos);
      return await this.dropRemovedGroupEvents(au.churchId, result);
    });
  }

  @httpGet("/timeline")
  public async getPosts(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const eventIds = req.query.eventIds ? req.query.eventIds.toString().split(",") : [];
      const result = await this.repos.event.loadTimeline(au.churchId, au.groupIds || [], eventIds);
      await CalendarHelper.addExceptionDates(result, this.repos);
      return await this.dropRemovedGroupEvents(au.churchId, result);
    });
  }

  @httpGet("/registerable")
  public async getRegisterable(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      return await this.repos.event.loadRegistrationEnabled(au.churchId);
    });
  }

  // CA-1: the caller's own event/room requests joined with their bookings + statuses.
  @httpGet("/requests/mine")
  public async getMyRequests(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const events = await this.repos.event.loadRequestsForPerson(au.churchId, au.personId);
      return await this.attachBookings(au.churchId, events);
    });
  }

  // #1476: a person's event/room requests for their record, gated like the approvals inbox.
  @httpGet("/requests/person/:personId")
  public async getRequestsForPerson(@requestParam("personId") personId: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.content.edit) && !au.checkAccess(Permissions.calendars.admin)) return this.json({}, 401);
      const events = await this.repos.event.loadRequestsForPerson(au.churchId, personId);
      return await this.attachBookings(au.churchId, events);
    });
  }

  @httpGet("/pending")
  public async getPendingApproval(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.content.edit) && !au.checkAccess(Permissions.calendars.admin)) return this.json({}, 401);
      return await this.repos.event.loadPendingApproval(au.churchId);
    });
  }

  @httpGet("/resolved")
  public async getResolved(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.content.edit) && !au.checkAccess(Permissions.calendars.admin)) return this.json({}, 401);
      return await this.repos.event.loadResolved(au.churchId);
    });
  }

  // #1644: the signed-in person's own calendar feed credentials; the client builds the feed URL.
  @httpGet("/subscribe/mine")
  public async subscribeMine(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.personId) return this.json({ error: "personId required" }, 400);
      return { churchId: au.churchId, personId: au.personId, token: CalendarFeedTokenHelper.create(au.churchId, au.personId) };
    });
  }

  @httpGet("/subscribe")
  public async subscribe(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      // authz-exempt: presence check only for the public ICS feed
      if (!req.query.churchId) return this.json({ error: "churchId required" }, 400);
      let newEvents: ics.EventAttributes[] = [];
      if (req.query.groupId) {
        // authz-exempt: public ICS feed; churchId is the published feed identifier
        const groupEvents = await this.repos.event.loadPublicForGroup(req.query.churchId.toString(), req.query.groupId.toString());
        if (groupEvents && groupEvents.length > 0) {
          await CalendarHelper.addExceptionDates(groupEvents, this.repos);
          newEvents = this.populateEventsForICS(groupEvents);
        }
      } else if (req.query.roomId) {
        // authz-exempt: public ICS feed; churchId is the published feed identifier
        const roomEvents = await this.repos.event.loadForRoom(req.query.churchId.toString(), req.query.roomId.toString());
        if (roomEvents && roomEvents.length > 0) {
          await CalendarHelper.addExceptionDates(roomEvents, this.repos);
          const masked = roomEvents.map((e: Event) => (e.visibility === "public" ? e : { ...e, title: "Reserved", description: "", location: "" }));
          newEvents = this.populateEventsForICS(masked);
        }
      } else if (req.query.curatedCalendarId) {
        // authz-exempt: public ICS feed; churchId is the published feed identifier
        const curatedEvents = await this.repos.curatedEvent.loadForEvents(req.query.curatedCalendarId.toString(), req.query.churchId.toString());
        if (curatedEvents && curatedEvents.length > 0) {
          await CalendarHelper.addExceptionDates(curatedEvents, this.repos);
          newEvents = this.populateEventsForICS(curatedEvents);
        }
      } else if (req.query.personId) {
        // authz-exempt: personal ICS feed (#1644); the HMAC token from /subscribe/mine is the credential
        const churchId = req.query.churchId.toString();
        const personId = req.query.personId.toString();
        if (!CalendarFeedTokenHelper.verify(churchId, personId, req.query.token)) {
          res.status(401).send("Invalid calendar link.");
          return;
        }
        const members = await getMembershipModuleGateway().loadGroupMembersForPerson(churchId, personId);
        const groupIds = [...new Set(members.map((m) => m.groupId))];
        const personEvents = await this.repos.event.loadTimeline(churchId, groupIds, []);
        if (personEvents && personEvents.length > 0) {
          await CalendarHelper.addExceptionDates(personEvents, this.repos);
          newEvents = this.populateEventsForICS(await this.dropRemovedGroupEvents(churchId, personEvents));
        }
      }
      const { error, value } = ics.createEvents(newEvents);

      if (error) {
        res.status(500).send("Error generating calendar.");
        return;
      }

      res.set("Content-Type", "text/calendar");
      res.send(value);
    });
  }

  @httpGet("/group/:groupId")
  public async getForGroup(@requestParam("groupId") groupId: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const result = await this.repos.event.loadForGroup(au.churchId, groupId);
      await CalendarHelper.addExceptionDates(result, this.repos);
      return result;
    });
  }

  @httpGet("/public/tag/:churchId/:tag")
  public async getPublicByTag(@requestParam("churchId") churchId: string, @requestParam("tag") tag: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      return EventController.withoutPrivateFields(await this.repos.event.loadByTag(churchId, tag));
    });
  }

  @httpGet("/public/registerable/:churchId")
  public async getPublicRegisterable(@requestParam("churchId") churchId: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      return EventController.withoutPrivateFields(await this.repos.event.loadRegistrationEnabled(churchId));
    });
  }

  // Single-event .ics for the public event page's "Add to my calendar" link.
  @httpGet("/public/:churchId/:id/ical")
  public async getPublicIcal(@requestParam("churchId") churchId: string, @requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      const event = await this.loadPublicEvent(churchId, id);
      if (!event) return this.json({}, 404);
      await CalendarHelper.addExceptionDates([event], this.repos);
      const { error, value } = ics.createEvents(this.populateEventsForICS([event]));
      if (error) {
        res.status(500).send("Error generating calendar.");
        return;
      }
      res.set("Content-Type", "text/calendar");
      res.send(value);
    });
  }

  @httpGet("/public/:churchId/:id")
  public async getPublicById(@requestParam("churchId") churchId: string, @requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      const event = await this.loadPublicEvent(churchId, id);
      if (!event) return null;
      const bookings = await this.repos.eventBooking.loadForEvent(churchId, id);
      const roomNames = bookings.filter((b) => b.roomId && b.status !== "rejected" && b.roomName).map((b) => b.roomName as string);
      // Registration prices are shown in the church's currency.
      const currency = event.registrationEnabled ? await ChurchCurrencyHelper.load(churchId) : undefined;
      return { ...EventController.withoutPrivateFields([event])[0], roomNames, currency };
    });
  }

  // Anonymous responses leave out the registration confirmation message: it is for registrants (often directions or a meeting link).
  private static withoutPrivateFields(events: Event[]): Event[] {
    return (events || []).map(({ confirmationMessage: _confirmationMessage, ...rest }) => rest);
  }

  private async loadPublicEvent(churchId: string, id: string): Promise<Event | null> {
    const event = await this.repos.event.load(churchId, id);
    if (!event) return null;
    if (event.approvalStatus === "pending" || event.approvalStatus === "rejected") return null;
    if (event.visibility !== "public" && !event.registrationEnabled) return null;
    return event;
  }

  @httpGet("/public/group/:churchId/:groupId")
  public async getPublicForGroup(@requestParam("churchId") churchId: string, @requestParam("groupId") groupId: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      const result = await this.repos.event.loadPublicForGroup(churchId, groupId);
      await CalendarHelper.addExceptionDates(result, this.repos);
      return EventController.withoutPrivateFields(result);
    });
  }

  // Holidays in a date window, for the bulk-event "skip holidays" preview.
  @httpGet("/holidays")
  public async holidays(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async () => {
      const start = req.query.start ? new Date(req.query.start.toString()) : new Date();
      const end = req.query.end ? new Date(req.query.end.toString()) : new Date(start.getFullYear() + 1, start.getMonth(), start.getDate());
      return HolidayHelper.getHolidays(start, end);
    });
  }

  @httpGet("/:id")
  public async get(@requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      return await this.repos.event.load(au.churchId, id);
    });
  }

  @httpPost("/")
  public async save(req: express.Request<{}, {}, Event[]>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const hasStaffAccess = au.checkAccess(Permissions.content.edit) || au.checkAccess(Permissions.calendars.admin);
      if (!hasStaffAccess) {
        for (const event of req.body) {
          if (!event.groupId || !au.leaderGroupIds?.includes(event.groupId)) return this.json({}, 401);
          if (event.id) {
            const existing = await this.repos.event.load(au.churchId, event.id);
            if (!existing || !existing.groupId || !au.leaderGroupIds?.includes(existing.groupId)) return this.json({}, 401);
          }
        }
      }
      const promises: Promise<Event>[] = [];
      req.body.forEach((event) => {
        event.churchId = au.churchId;
        const isNew = !event.id;
        promises.push(
          this.repos.event.save(event).then(async (saved) => {
            await WebhookDispatcher.emit(au.churchId, isNew ? "event.created" : "event.updated", saved);
            return saved;
          })
        );
      });
      const result = await Promise.all(promises);
      return result;
    });
  }

  // Pre-save conflict check for a proposed event + room/resource bookings.
  // authz-exempt: self-service — read-only conflict check over data scoped to au.churchId
  @httpPost("/conflicts")
  public async conflicts(req: express.Request<{}, {}, ProposedBooking & { timeZone?: string }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const proposed: ProposedBooking = {
        eventId: req.body.eventId,
        start: req.body.start,
        end: req.body.end,
        recurrenceRule: req.body.recurrenceRule,
        setupMinutes: req.body.setupMinutes,
        teardownMinutes: req.body.teardownMinutes,
        startTime: req.body.startTime,
        endTime: req.body.endTime,
        roomIds: req.body.roomIds || [],
        resources: req.body.resources || []
      };
      // Days already deleted from an existing series should not report conflicts.
      if (proposed.eventId && proposed.recurrenceRule) {
        proposed.exceptionDates = (await this.repos.eventException.loadForEvents(au.churchId, [proposed.eventId])).map((e) => e.exceptionDate);
      }
      const { windowStart, windowEnd } = ConflictHelper.computeWindow(proposed.start);
      const resourceIds = proposed.resources.map((r) => r.resourceId);
      const church = await getMembershipModuleGateway().loadChurch(au.churchId);
      // Without a church time zone, word the warnings in the browser's zone so they match the rest of the page.
      const timeZone = church?.timeZone || req.body.timeZone;

      return ConflictHelper.findConflicts(proposed, {
        windowStart,
        windowEnd,
        roomBookings: await this.repos.eventBooking.loadActiveForRooms(au.churchId, proposed.roomIds, proposed.eventId),
        resourceBookings: await this.repos.eventBooking.loadActiveForResources(au.churchId, resourceIds, proposed.eventId),
        rooms: await this.repos.room.loadByIds(au.churchId, proposed.roomIds),
        resources: await this.repos.resource.loadByIds(au.churchId, resourceIds),
        blockouts: await this.repos.calendarBlockout.loadOverlapping(au.churchId, windowStart, windowEnd),
        timeZone
      });
    });
  }

  // Non-staff event request: creates a private, pending event (plus bookings)
  // that surfaces in the approvals inbox.
  @httpPost("/request")
  public async request(req: express.Request<{}, {}, EventRequestBody>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.churchId || !au.personId) return this.json({}, 401);
      const groupId = req.body.groupId && (au.groupIds?.includes(req.body.groupId) || au.checkAccess(Permissions.content.edit)) ? req.body.groupId : undefined;
      const event: Event = {
        churchId: au.churchId,
        groupId,
        title: typeof req.body.title === "string" ? req.body.title.slice(0, 255) : undefined,
        description: typeof req.body.description === "string" ? req.body.description.slice(0, 10000) : undefined,
        location: typeof req.body.location === "string" ? req.body.location.slice(0, 255) : undefined,
        start: req.body.start ? new Date(req.body.start) : undefined,
        end: req.body.end ? new Date(req.body.end) : undefined,
        allDay: req.body.allDay,
        recurrenceRule: req.body.recurrenceRule,
        visibility: "private",
        approvalStatus: "pending",
        requestedBy: au.personId
      };
      const saved = await this.repos.event.save(event);
      const roomIds = Array.isArray(req.body.roomIds) ? req.body.roomIds.slice(0, 50) : [];
      const resources = Array.isArray(req.body.resources) ? req.body.resources.slice(0, 50) : [];
      const bookings = await this.saveBookingsForEvent(au, saved.id, roomIds, resources);
      await EventRequestNotifier.notifyApprovers(au.churchId, au.personId, saved);
      return { event: saved, bookings };
    });
  }

  // Bulk-create events from an uploaded .ics file.
  @httpPost("/ical")
  public async importIcal(req: express.Request<{}, {}, { ics: string; groupId: string; visibility?: string }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.content.edit)) return this.json({}, 401);
      if (!req.body.ics || !req.body.groupId) return this.json({ error: "ics and groupId are required" }, 400);
      const timeZone = (await getMembershipModuleGateway().loadChurch(au.churchId))?.timeZone;
      const parsed = IcsHelper.parseEvents(req.body.ics, timeZone).slice(0, 500);
      const result: Event[] = [];
      for (const ev of parsed) {
        const event: Event = {
          churchId: au.churchId,
          groupId: req.body.groupId,
          title: ev.title || "(untitled)",
          description: ev.description,
          location: ev.location,
          start: ev.start,
          end: ev.end,
          allDay: ev.allDay,
          recurrenceRule: ev.recurrenceRule,
          visibility: req.body.visibility || "public"
        };
        result.push(await this.repos.event.save(event));
      }
      return result;
    });
  }

  // authz-exempt: gated by resolveEvent(...) → content.edit/calendars.admin check
  @httpPost("/:id/approve")
  public async approve(@requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.resolveEvent(req, res, id, "approved");
  }

  // authz-exempt: gated by resolveEvent(...) → content.edit/calendars.admin check
  @httpPost("/:id/reject")
  public async reject(@requestParam("id") id: string, req: express.Request<{}, {}, { reason?: string }>, res: express.Response): Promise<unknown> {
    return this.resolveEvent(req, res, id, "rejected", req.body?.reason);
  }

  // authz-exempt: gated by content.edit/calendars.admin check
  // #1603: move a request (the event when it is a request, and every booking on it) to the person it is for.
  @httpPost("/:id/requester")
  public async setRequester(@requestParam("id") id: string, req: express.Request<{}, {}, { personId?: string }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.content.edit) && !au.checkAccess(Permissions.calendars.admin)) return this.json({}, 401);
      const event = await this.repos.event.load(au.churchId, id);
      if (!event) return this.json({}, 404);
      const personId = req.body?.personId;
      if (!personId) return this.json({ error: "personId is required" }, 400);
      const person = await getMembershipModuleGateway().loadPerson(au.churchId, personId);
      if (!person) return this.json({ error: "Person not found" }, 400);
      await this.repos.eventBooking.setRequestedByForEvent(au.churchId, id, personId);
      const bookings = await this.repos.eventBooking.loadForEvent(au.churchId, id);
      let result = event;
      if (event.approvalStatus) {
        event.requestedBy = personId;
        result = await this.repos.event.save(event);
      }
      return { event: result, bookings };
    });
  }

  @httpDelete("/:id")
  public async delete(@requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const existing = await this.repos.event.load(au.churchId, id);
      // CA-1: a requester may withdraw their own still-pending request.
      const isSelfCancel = !!existing && existing.requestedBy === au.personId && existing.approvalStatus === "pending";
      const hasStaffAccess = au.checkAccess(Permissions.content.edit) || au.checkAccess(Permissions.calendars.admin);
      const isGroupLeader = !!existing?.groupId && !!au.leaderGroupIds?.includes(existing.groupId);
      if (!hasStaffAccess && !isGroupLeader && !isSelfCancel) return this.json({}, 401);
      else {
        await this.repos.event.delete(au.churchId, id);
        await this.repos.eventBooking.deleteForEvent(au.churchId, id);
        await WebhookDispatcher.emit(au.churchId, "event.destroyed", { id, churchId: au.churchId });
        return this.json({});
      }
    });
  }

  private resolveEvent(req: express.Request, res: express.Response, id: string, status: "approved" | "rejected", reason?: string) {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.content.edit) && !au.checkAccess(Permissions.calendars.admin)) return this.json({}, 401);
      const event = await this.repos.event.load(au.churchId, id);
      if (!event) return this.json({}, 404);
      event.approvalStatus = status;
      event.resolvedBy = au.personId;
      event.resolvedDate = new Date();
      if (status === "approved") event.visibility = "public";
      else if (status === "rejected") event.visibility = "private";
      const result = await this.repos.event.save(event);
      if (event.requestedBy) {
        try {
          await NotificationService.createNotifications([event.requestedBy], au.churchId, "event", event.id, decisionMessage(`Your event request "${event.title}" was ${status}`, reason), "/mobile/myRequests");
        } catch (e) {
          console.error("[EventController] Failed to notify event requester:", e);
        }
      }
      return result;
    });
  }

  // A stale JWT or a curated calendar can still reference a deleted (soft-removed) group (#1324).
  private async dropRemovedGroupEvents(churchId: string, events: Event[]) {
    const groupIds = [...new Set(events.filter((e) => e.groupId).map((e) => e.groupId))];
    if (groupIds.length === 0) return events;
    const activeIds = new Set(await getMembershipModuleGateway().loadActiveGroupIds(churchId, groupIds));
    return events.filter((e) => !e.groupId || activeIds.has(e.groupId));
  }

  private async attachBookings(churchId: string, events: Event[]) {
    const result = [];
    for (const event of events) {
      const bookings = await this.repos.eventBooking.loadForEvent(churchId, event.id);
      result.push({ ...event, bookings });
    }
    return result;
  }

  private async saveBookingsForEvent(au: AuthenticatedUser, eventId: string, roomIds: string[], resources: { resourceId: string; quantity: number }[]): Promise<EventBooking[]> {
    const members = au.personId ? await getMembershipModuleGateway().loadGroupMembersForPerson(au.churchId, au.personId) : [];
    const requesterGroupIds = members.map((m) => m.groupId);
    const result: EventBooking[] = [];
    for (const roomId of roomIds) {
      const room = await this.repos.room.load(au.churchId, roomId);
      if (!room) continue;
      result.push(await this.repos.eventBooking.save({
        churchId: au.churchId,
        eventId,
        roomId,
        quantity: 1,
        status: ApprovalHelper.determineStatus(room.approvalGroupId, requesterGroupIds),
        requestedBy: au.personId,
        requestedDate: new Date()
      }));
    }
    for (const r of resources) {
      const resource = await this.repos.resource.load(au.churchId, r.resourceId);
      if (!resource) continue;
      result.push(await this.repos.eventBooking.save({
        churchId: au.churchId,
        eventId,
        resourceId: r.resourceId,
        quantity: r.quantity || 1,
        status: ApprovalHelper.determineStatus(resource.approvalGroupId, requesterGroupIds),
        requestedBy: au.personId,
        requestedDate: new Date()
      }));
    }
    return result;
  }

  private populateEventsForICS(events: Event[]) {
    const result: ics.EventAttributes[] = [];
    events.forEach((ev: Event) => {
      if (!ev.start) return;
      const newEv: ics.EventAttributes = {
        start: new Date(ev.start).getTime(),
        end: new Date(ev.end || ev.start).getTime(),
        title: ev.title,
        description: ev.description || ""
      };
      if (ev.location) newEv.location = ev.location;
      if (ev.recurrenceRule) newEv.recurrenceRule = ev.recurrenceRule;
      // ics writes a bare "EXDATE:" for an empty array, which strict clients reject
      const exclusionDates = (ev.exceptionDates || []).map((d) => new Date(d).getTime());
      if (exclusionDates.length > 0) newEv.exclusionDates = exclusionDates;
      result.push(newEv);
    });
    return result;
  }
}
