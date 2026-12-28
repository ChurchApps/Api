import "reflect-metadata";
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import type express from "express";
import type { Event, EventException } from "../../models/index.js";
import { assertCalledWith } from "../../../../__tests__/assertHelpers.js";

const mockGateway = { loadGroupMembersForPerson: mock.fn(async (): Promise<unknown[]> => []), loadActiveGroupIds: mock.fn(async (_c: string, ids: string[]) => ids) };
mock.module("../ContentBaseController.js", { exports: { ContentBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../../../shared/helpers/IcsWriter.js", { exports: { IcsWriter: { createEvents: mock.fn() } } });
mock.module("../../helpers/index.js", {
  exports: {
    CalendarHelper: { addExceptionDates: mock.fn(async (events: { exceptionDates?: string[] }[]) => events.forEach((e) => { e.exceptionDates = ["2026-10-25"]; })) },
    HolidayHelper: { getHolidays: mock.fn() },
    Permissions: { content: { edit: "contentEdit" }, calendars: { admin: "calendarsAdmin" } }
  }
});
mock.module("../../helpers/ApprovalHelper.js", { exports: { ApprovalHelper: { determineStatus: mock.fn(() => "pending") } } });
mock.module("../../helpers/ConflictHelper.js", { exports: { ConflictHelper: { findConflicts: mock.fn() } } });
mock.module("../../helpers/IcsHelper.js", { exports: { IcsHelper: { parseEvents: mock.fn() } } });
mock.module("../../../../shared/webhooks/index.js", { exports: { WebhookDispatcher: { emit: mock.fn() } } });
mock.module("../../../../shared/modules/index.js", { exports: { getMembershipModuleGateway: () => mockGateway } });
mock.module("../../../../shared/helpers/NotificationService.js", { exports: { NotificationService: { createNotifications: mock.fn() } } });

const { EventController } = await import("../EventController.js");
const { EventExceptionController } = await import("../EventExceptionController.js");
type EventController = InstanceType<typeof EventController>;
type EventExceptionController = InstanceType<typeof EventExceptionController>;

type JsonResult = { obj: unknown; status: number };
type Repos = ReturnType<typeof makeRepos>;
interface WireOpts { leaderGroupIds?: string[]; access?: string[] }

const res = {} as express.Response;
const emptyQuery = { query: {} } as express.Request;
const noReq = {} as express.Request;
const exceptionReq = (eventId: string) => ({ body: [{ eventId, exceptionDate: "2026-10-25" }] } as express.Request);
const ids = (result: unknown) => (result as Event[]).map((e) => e.id);
const statusOf = (result: unknown) => (result as JsonResult).status;

const groupEvent = { id: "e1", churchId: "c1", groupId: "g1", recurrenceRule: "FREQ=WEEKLY" };

function makeRepos() {
  return {
    event: {
      load: mock.fn(async (_c: string, id: string) => (id === "e1" ? { ...groupEvent } : undefined)),
      loadTimeline: mock.fn(async (): Promise<Event[]> => [{ ...groupEvent }]),
      loadTimelineGroup: mock.fn(async (): Promise<Event[]> => [{ ...groupEvent }]),
      delete: mock.fn(async (): Promise<void> => undefined)
    },
    eventBooking: { deleteForEvent: mock.fn(async (): Promise<void> => undefined) },
    eventException: {
      load: mock.fn(async () => ({ id: "x1", churchId: "c1", eventId: "e1" })),
      save: mock.fn(async (x: EventException) => ({ ...x, id: "x1" })),
      delete: mock.fn(async (): Promise<void> => undefined)
    }
  };
}

function wire<T extends EventController | EventExceptionController>(controller: T, repos: Repos, opts: WireOpts = {}) {
  const au = { churchId: "c1", personId: "p1", groupIds: ["g1"], leaderGroupIds: opts.leaderGroupIds ?? [], checkAccess: (perm: string) => (opts.access ?? []).includes(perm) };
  Object.assign(controller, {
    repos,
    actionWrapper: (_req: express.Request, _res: express.Response, action: (a: typeof au) => unknown) => action(au),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return controller;
}

describe("issue 1321: Me page timeline carries deleted occurrences", () => {
  it("GET /timeline includes exceptionDates", async () => {
    const c = wire(new EventController(), makeRepos());
    const result = await c.getPosts(emptyQuery, res);
    assert.deepEqual((result as Event[])[0].exceptionDates, ["2026-10-25"]);
  });

  it("GET /timeline/group/:groupId includes exceptionDates", async () => {
    const c = wire(new EventController(), makeRepos());
    const result = await c.getPostsForGroup("g1", emptyQuery, res);
    assert.deepEqual((result as Event[])[0].exceptionDates, ["2026-10-25"]);
  });
});

describe("issue 1324: Me page timeline hides events of a deleted group", () => {
  const removedEvent = { id: "e2", churchId: "c1", groupId: "gRemoved" };
  const churchEvent = { id: "e3", churchId: "c1" };

  function timelineRepos() {
    const repos = makeRepos();
    const rows = () => [{ ...groupEvent }, { ...removedEvent }, { ...churchEvent }];
    repos.event.loadTimeline = mock.fn(async (): Promise<Event[]> => rows());
    repos.event.loadTimelineGroup = mock.fn(async (): Promise<Event[]> => rows());
    return repos;
  }

  beforeEach(() => mockGateway.loadActiveGroupIds.mock.mockImplementation(async (_c: string, ids: string[]) => ids.filter((id) => id !== "gRemoved")));
  afterEach(() => mockGateway.loadActiveGroupIds.mock.mockImplementation(async (_c: string, ids: string[]) => ids));

  it("GET /timeline drops the removed group's event and keeps active-group and church events", async () => {
    const c = wire(new EventController(), timelineRepos());
    const result = await c.getPosts(emptyQuery, res);
    assert.deepEqual(ids(result), ["e1", "e3"]);
    assertCalledWith(mockGateway.loadActiveGroupIds, "c1", ["g1", "gRemoved"]);
  });

  it("GET /timeline/group/:groupId drops the removed group's event", async () => {
    const c = wire(new EventController(), timelineRepos());
    const result = await c.getPostsForGroup("g1", emptyQuery, res);
    assert.deepEqual(ids(result), ["e1", "e3"]);
  });

  it("keeps only groupless events when no group is active", async () => {
    mockGateway.loadActiveGroupIds.mock.mockImplementation(async () => []);
    const c = wire(new EventController(), timelineRepos());
    const result = await c.getPosts(emptyQuery, res);
    assert.deepEqual(ids(result), ["e3"]);
  });

  it("skips the group lookup when the timeline is empty", async () => {
    mockGateway.loadActiveGroupIds.mock.resetCalls();
    const repos = makeRepos();
    repos.event.loadTimeline = mock.fn(async (): Promise<Event[]> => []);
    const c = wire(new EventController(), repos);
    assert.deepEqual(await c.getPosts(emptyQuery, res), []);
    assert.equal(mockGateway.loadActiveGroupIds.mock.callCount(), 0);
  });
});

describe("issue 1321: group leaders can delete their group's events", () => {
  it("leader of the event's group can delete the event", async () => {
    const repos = makeRepos();
    const c = wire(new EventController(), repos, { leaderGroupIds: ["g1"] });
    const result = await c.delete("e1", noReq, res);
    assert.equal(statusOf(result), undefined);
    assertCalledWith(repos.event.delete, "c1", "e1");
  });

  it("calendar admin can delete the event", async () => {
    const repos = makeRepos();
    const c = wire(new EventController(), repos, { access: ["calendarsAdmin"] });
    await c.delete("e1", noReq, res);
    assertCalledWith(repos.event.delete, "c1", "e1");
  });

  it("leader of a different group cannot delete the event", async () => {
    const repos = makeRepos();
    const c = wire(new EventController(), repos, { leaderGroupIds: ["g2"] });
    const result = await c.delete("e1", noReq, res);
    assert.equal(statusOf(result), 401);
    assert.equal(repos.event.delete.mock.callCount(), 0);
  });

  it("leader of the event's group can delete one occurrence", async () => {
    const repos = makeRepos();
    const c = wire(new EventExceptionController(), repos, { leaderGroupIds: ["g1"] });
    const result = await c.save(exceptionReq("e1"), res);
    assert.equal(statusOf(result), undefined);
    assert.ok(repos.eventException.save.mock.callCount() > 0);
  });

  it("leader of the event's group can restore an occurrence", async () => {
    const repos = makeRepos();
    const c = wire(new EventExceptionController(), repos, { leaderGroupIds: ["g1"] });
    await c.delete("x1", noReq, res);
    assertCalledWith(repos.eventException.delete, "c1", "x1");
  });

  it("leader of a different group cannot add or remove exceptions", async () => {
    const repos = makeRepos();
    const c = wire(new EventExceptionController(), repos, { leaderGroupIds: ["g2"] });
    assert.equal(statusOf(await c.save(exceptionReq("e1"), res)), 401);
    assert.equal(statusOf(await c.delete("x1", noReq, res)), 401);
    assert.equal(repos.eventException.save.mock.callCount(), 0);
    assert.equal(repos.eventException.delete.mock.callCount(), 0);
  });

  it("an exception for an unknown event is rejected for non-staff", async () => {
    const repos = makeRepos();
    const c = wire(new EventExceptionController(), repos, { leaderGroupIds: ["g1"] });
    assert.equal(statusOf(await c.save(exceptionReq("nope"), res)), 401);
  });
});
