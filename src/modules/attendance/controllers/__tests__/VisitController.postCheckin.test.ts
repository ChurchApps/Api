import "reflect-metadata";
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import type express from "express";
import type { Session, ServiceTime, Visit, VisitSession } from "../../models/index.js";
import type { GateGroup } from "../../helpers/CheckinGateHelper.js";
import { assertCalledWith } from "../../../../__tests__/assertHelpers.js";

mock.module("../AttendanceBaseController.js", { exports: { AttendanceBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../../../shared/helpers/index.js", { exports: { Permissions: { attendance: { edit: "e", checkin: "c", view: "v" } } } });
mock.module("../../db/transaction.js", { exports: { withAttendanceTransaction: (action: () => Promise<unknown>) => action() } });
mock.module("../../../../shared/webhooks/index.js", { exports: { WebhookDispatcher: { emit: mock.fn() } } });

const gateway = { loadPeople: mock.fn(async (_c: string, ids: string[]) => ids.filter((id) => id !== "outsider").map((id) => ({ id, displayName: id }))), loadGroupsForCheckin: mock.fn(), loadSetting: mock.fn(), loadHouseholdPeople: mock.fn(), loadChurch: mock.fn(), loadCampusTimeZones: mock.fn(async () => ({})), loadCampusTimeZone: mock.fn(async (): Promise<string | null> => null) };
mock.module("../../../../shared/modules/index.js", { exports: { getMembershipModuleGateway: () => gateway } });
// jest.requireActual: the real helpers, loaded after the mocks above so they see the same mocked modules.
const { CheckinGateHelper } = await import("../../helpers/CheckinGateHelper.js");
const { CheckinTimeZoneHelper } = await import("../../helpers/CheckinTimeZoneHelper.js");
mock.module("../../helpers/index.js", { exports: { SecurityCodeHelper: { generate: () => "ABCD" }, CheckinGateHelper, CheckinTimeZoneHelper } });

const { VisitController } = await import("../VisitController.js");

type TestAu = { churchId: string; id: string; personId?: string; checkAccess: (perm: string) => boolean };
type CheckinResult = {
  status?: number;
  obj?: { error?: string; warning?: boolean; groups?: { groupId: string; groupName?: string; reason?: string }[] };
  securityCode?: string;
};
interface ControllerOpts {
  au?: TestAu;
  visits?: Visit[];
  visitSessions?: VisitSession[];
  sessions?: Session[];
  serviceTimes?: ServiceTime[];
  counts?: { groupId: string; total: number; volunteers: number; guests: number }[];
  groups?: GateGroup[];
  ratioSetting?: string;
  household?: { id: string }[];
}
const asReq = (r: Partial<express.Request>) => r as express.Request;
const res = {} as express.Response;

function makeController(opts: ControllerOpts = {}) {
  const repos = {
    visit: {
      convertAllToModel: (_c: string, rows: Visit[]) => rows,
      convertToModel: (_c: string, row: Visit) => row,
      loadLastLoggedDate: mock.fn(async (): Promise<Date | null> => null),
      loadByServiceDatePeopleIds: mock.fn(async (): Promise<Visit[]> => opts.visits ?? []),
      loadByCodeToday: mock.fn(async (): Promise<Visit[]> => []),
      countActiveByGroupToday: mock.fn(async () => opts.counts ?? []),
      save: mock.fn(async (v: Visit) => { if (!v.id) v.id = "vis1"; return v; }),
      delete: mock.fn(),
      loadConsecutiveWeekStreaks: mock.fn(async () => ({}))
    },
    visitSession: {
      convertAllToModel: (_c: string, rows: VisitSession[]) => rows,
      loadByVisitIds: mock.fn(async () => opts.visitSessions ?? []),
      save: mock.fn(async (v: VisitSession) => v),
      delete: mock.fn()
    },
    serviceTime: { loadByIds: mock.fn(async () => opts.serviceTimes ?? []) },
    service: { loadAll: mock.fn(async (): Promise<{ id: string; campusId?: string | null }[]> => []) },
    session: {
      convertAllToModel: (_c: string, rows: Session[]) => rows,
      loadByIds: mock.fn(async () => opts.sessions ?? []),
      loadByGroupServiceTimeDate: mock.fn(async (): Promise<Session | null> => ({ id: "sess1" })),
      save: mock.fn(async (s: Session) => { s.id = "sess1"; return s; })
    }
  };
  gateway.loadGroupsForCheckin.mock.mockImplementation(async () => (opts.groups ?? []));
  gateway.loadSetting.mock.mockImplementation(async () => (opts.ratioSetting ?? null));
  gateway.loadHouseholdPeople.mock.mockImplementation(async () => (opts.household ?? [{ id: "p1" }]));
  gateway.loadChurch.mock.mockImplementation(async () => ({ id: "c1", timeZone: "America/Chicago" }));

  const au: TestAu = opts.au ?? { churchId: "c1", id: "u1", checkAccess: () => true };
  const controller = Object.assign(new VisitController(), {
    repos,
    actionWrapper: (_req: unknown, _res: unknown, action: (user: TestAu) => Promise<unknown>) => action(au),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return { controller, repos };
}

// Stands in for a test's own user in place of the one makeController was given.
const actAs = (controller: VisitController, au: TestAu) =>
  Object.assign(controller, { actionWrapper: (_req: unknown, _res: unknown, action: (user: TestAu) => Promise<unknown>) => action(au) });

function req(body: Visit[] | null, ack = false) {
  return asReq({ query: { serviceId: "s1", peopleIds: "p1", checkDuplicates: "false", acknowledgeWarnings: ack ? "true" : "false" }, body });
}

const memberVisit = (): Visit[] => [{ personId: "p1", checkinType: "member", visitSessions: [{ session: { serviceTimeId: "st1", groupId: "g1" } }] }];

// jest's mockReset(): fresh mocks with no implementation (makeController gives them one).
beforeEach(() => {
  gateway.loadGroupsForCheckin = mock.fn();
  gateway.loadSetting = mock.fn();
  gateway.loadHouseholdPeople = mock.fn();
  gateway.loadChurch = mock.fn();
});

// ChurchAppsSupport#1426: removing Check-in from Everyone must leave family self check-in working.
describe("self check-in without the Check-in permission", () => {
  const member = { churchId: "c1", id: "u1", personId: "p1", checkAccess: () => false };

  it("saves a check-in for the caller's own household", async () => {
    const { controller, repos } = makeController({ au: member });
    await controller.postCheckin(req(memberVisit()), res);
    assert.notEqual(repos.visit.save.mock.callCount(), 0);
  });

  it("refuses a check-in for someone outside the household", async () => {
    const { controller, repos } = makeController({ au: member, household: [{ id: "p1" }] });
    const result = (await controller.postCheckin(asReq({ ...req(memberVisit()), query: { serviceId: "s1", peopleIds: "p2" } }), res)) as CheckinResult;
    assert.equal(result.status, 403);
    assert.equal(repos.visit.save.mock.callCount(), 0);
  });
});

describe("postCheckin capacity gate", () => {
  it("returns 409 capacity and saves NOTHING when the room is over capacity", async () => {
    const { controller, repos } = makeController({
      groups: [{ id: "g1", name: "Nursery", capacity: 1, checkinClosed: false }],
      counts: [{ groupId: "g1", total: 1, volunteers: 0, guests: 0 }]
    });
    const result = (await controller.postCheckin(req(memberVisit()), res)) as CheckinResult;
    assert.equal(result.status, 409);
    assert.equal(result.obj.error, "capacity");
    assert.equal(result.obj.groups[0].groupId, "g1");
    assert.equal(repos.visit.save.mock.callCount(), 0);
    assert.equal(repos.visitSession.save.mock.callCount(), 0);
  });
});

// ChurchAppsSupport#1755: a group closed after someone checked into it must not block their next check-in.
describe("postCheckin closed group", () => {
  const groups = [{ id: "g1", name: "Nursery", checkinClosed: true }, { id: "g2", name: "Toddlers", checkinClosed: false }];
  const twoGroups = (): Visit[] => [{ personId: "p1", checkinType: "member", visitSessions: [{ session: { serviceTimeId: "st1", groupId: "g1" } }, { session: { serviceTimeId: "st2", groupId: "g2" } }] }];

  it("saves when the closed group's session is one the person already holds today", async () => {
    const { controller, repos } = makeController({ groups, counts: [], visits: [{ id: "v0", personId: "p1" }], visitSessions: [{ id: "vs0", visitId: "v0", sessionId: "sess1" }] });
    repos.session.loadByGroupServiceTimeDate = mock.fn(async (_c: string, groupId: string): Promise<Session | null> => ({ id: groupId === "g1" ? "sess1" : "sess2" }));
    const result = (await controller.postCheckin(req(twoGroups()), res)) as CheckinResult;
    assert.notEqual(result?.status, 409);
    assert.notEqual(repos.visit.save.mock.callCount(), 0);
  });

  it("still refuses a newly picked closed group", async () => {
    const { controller, repos } = makeController({ groups, counts: [] });
    repos.session.loadByGroupServiceTimeDate = mock.fn(async (_c: string, groupId: string): Promise<Session | null> => ({ id: groupId === "g1" ? "sess1" : "sess2" }));
    const result = (await controller.postCheckin(req(twoGroups()), res)) as CheckinResult;
    assert.equal(result.status, 409);
    assert.deepEqual(result.obj.groups, [{ groupId: "g1", groupName: "Nursery", reason: "capacity" }]);
    assert.equal(repos.visit.save.mock.callCount(), 0);
  });
});

describe("postCheckin service time window", () => {
  afterEach(() => mock.timers.reset());
  // Sunday 9:00 AM service; check-in opens 30 min before and closes 15 min after the 10:15 end.
  const sunday9 = { id: "st1", dayOfWeek: 0, startTime: "09:00:00", endTime: "10:15:00", checkinOpenMinutes: 30, checkinCloseMinutes: 15 };
  const groups = [{ id: "g1", name: "Nursery", checkinClosed: false }];

  it("returns 409 notOpen and saves NOTHING outside the check-in window", async () => {
    mock.timers.enable({ apis: ["Date", "setInterval"], now: new Date("2026-10-13T09:00:00-05:00") });
    const { controller, repos } = makeController({ groups, counts: [], serviceTimes: [sunday9] });
    const result = (await controller.postCheckin(req(memberVisit()), res)) as CheckinResult;
    assert.equal(result.status, 409);
    assert.equal(result.obj.error, "notOpen");
    assert.deepEqual(result.obj.groups[0], { groupId: "g1", groupName: "Nursery", reason: "notOpen" });
    assert.equal(repos.visit.save.mock.callCount(), 0);
  });

  it("re-posts a session the person already holds after its window closes, so another time can be added", async () => {
    mock.timers.enable({ apis: ["Date", "setInterval"], now: new Date("2026-10-13T09:00:00-05:00") });
    const visits = [{ id: "v0", personId: "p1" }];
    const visitSessions = [{ id: "vs0", visitId: "v0", sessionId: "sess1" }];
    const { controller, repos } = makeController({ groups, counts: [], serviceTimes: [sunday9], visits, visitSessions });
    const result = (await controller.postCheckin(req(memberVisit()), res)) as CheckinResult;
    assert.notEqual(result?.status, 409);
    assert.notEqual(repos.visit.save.mock.callCount(), 0);
  });

  it("saves inside the check-in window", async () => {
    mock.timers.enable({ apis: ["Date", "setInterval"], now: new Date("2026-10-11T08:45:00-05:00") });
    const { controller, repos } = makeController({ groups, counts: [], serviceTimes: [sunday9] });
    await controller.postCheckin(req(memberVisit()), res);
    assert.notEqual(repos.visit.save.mock.callCount(), 0);
  });

  it("saves 40 minutes after the start when the schedule has no end time or close minutes (#1461)", async () => {
    mock.timers.enable({ apis: ["Date", "setInterval"], now: new Date("2026-10-11T09:40:00-05:00") });
    const startOnly: ServiceTime = { id: "st1", dayOfWeek: 0, startTime: "09:00:00", endTime: null, checkinOpenMinutes: null, checkinCloseMinutes: null };
    const { controller, repos } = makeController({ groups, counts: [], serviceTimes: [startOnly] });
    const result = (await controller.postCheckin(req(memberVisit()), res)) as CheckinResult;
    assert.notEqual(result?.status, 409);
    assert.notEqual(repos.visit.save.mock.callCount(), 0);
  });
});

describe("postCheckin passthrough", () => {
  it("persists checkinType and returns securityCode when the gate passes", async () => {
    const { controller, repos } = makeController({ groups: [{ id: "g1", name: "Nursery", capacity: 10, checkinClosed: false }], counts: [] });
    const result = (await controller.postCheckin(req(memberVisit()), res)) as CheckinResult;
    assert.notEqual(repos.visit.save.mock.callCount(), 0);
    assert.equal(repos.visit.save.mock.calls[0].arguments[0].checkinType, "member");
    assert.equal(result.securityCode, "ABCD");
  });

  it("returns the visit's existing securityCode on re-check-in instead of an unsaved fresh one", async () => {
    const { controller, repos } = makeController({ groups: [{ id: "g1", name: "Nursery", capacity: 10, checkinClosed: false }], counts: [] });
    repos.visit.loadByServiceDatePeopleIds = mock.fn(async (): Promise<Visit[]> => [{ id: "old1", personId: "p1", securityCode: "ZZZZ" }]);
    const body = memberVisit();
    body[0].securityCode = "ZZZZ";
    const result = (await controller.postCheckin(req(body), res)) as CheckinResult;
    assert.equal(result.securityCode, "ZZZZ");
    assert.equal(repos.visit.save.mock.calls[0].arguments[0].securityCode, "ZZZZ");
    assert.equal(repos.visit.loadByCodeToday.mock.callCount(), 0);
  });

  it("replaces a client-supplied code nobody in the batch holds today, and never saves client ids", async () => {
    const { controller, repos } = makeController({ groups: [], counts: [] });
    const body = memberVisit();
    body[0].id = "otherFamilyVisit";
    body[0].securityCode = "EVIL";
    body[0].visitSessions[0].id = "otherFamilyVisitSession";
    const result = (await controller.postCheckin(req(body), res)) as CheckinResult;
    assert.equal(result.securityCode, "ABCD");
    const saved = repos.visit.save.mock.calls[0].arguments[0];
    assert.equal(saved.securityCode, "ABCD");
    assert.notEqual(saved.id, "otherFamilyVisit");
    assert.equal(repos.visitSession.save.mock.calls[0].arguments[0].id, null);
  });

  it("legacy check-in with no group config saves normally", async () => {
    const { controller, repos } = makeController({ groups: [], counts: [] });
    await controller.postCheckin(req(memberVisit()), res);
    assert.notEqual(repos.visit.save.mock.callCount(), 0);
  });
});

describe("postCheckin session resolution", () => {
  it("awaits lazy session creation so visitSessions carry the new sessionId", async () => {
    const { controller, repos } = makeController({ groups: [], counts: [] });
    repos.session.loadByGroupServiceTimeDate = mock.fn(async (): Promise<Session | null> => null);
    repos.session.save = mock.fn(async (s: Session) => {
      await new Promise((r) => setTimeout(r, 10));
      s.id = "sessNew";
      return s;
    });
    await controller.postCheckin(req(memberVisit()), res);
    assert.notEqual(repos.visitSession.save.mock.callCount(), 0);
    assert.equal(repos.visitSession.save.mock.calls[0].arguments[0].sessionId, "sessNew");
  });
});

describe("postCheckin ratio warn mode", () => {
  const ratioGroups = [{ id: "g1", name: "Nursery", checkinClosed: false, volunteerRatio: 5, minVolunteers: 1 }];

  it("returns a 409 warning (nothing saved) when unacknowledged", async () => {
    const { controller, repos } = makeController({ groups: ratioGroups, counts: [], ratioSetting: "warn" });
    const result = (await controller.postCheckin(req(memberVisit()), res)) as CheckinResult;
    assert.equal(result.status, 409);
    assert.equal(result.obj.warning, true);
    assert.equal(repos.visit.save.mock.callCount(), 0);
  });

  it("proceeds when acknowledgeWarnings=true", async () => {
    const { controller, repos } = makeController({ groups: ratioGroups, counts: [], ratioSetting: "warn" });
    await controller.postCheckin(req(memberVisit(), true), res);
    assert.notEqual(repos.visit.save.mock.callCount(), 0);
  });

  it("block mode returns a hard 409 ratio", async () => {
    const { controller, repos } = makeController({ groups: ratioGroups, counts: [], ratioSetting: "block" });
    const result = (await controller.postCheckin(req(memberVisit()), res)) as CheckinResult;
    assert.equal(result.status, 409);
    assert.equal(result.obj.error, "ratio");
    assert.equal(repos.visit.save.mock.callCount(), 0);
  });
});

describe("postCheckin permissions", () => {
  it("allows regular authenticated members with a personId even if checkAccess is false", async () => {
    const { controller, repos } = makeController({ groups: [], counts: [] });
    actAs(controller, { churchId: "c1", id: "u1", personId: "p1", checkAccess: () => false });
    const result = (await controller.postCheckin(req(memberVisit()), res)) as CheckinResult;
    assert.notEqual(result?.status, 401);
    assert.notEqual(repos.visit.save.mock.callCount(), 0);
  });

  it("returns 401 when unprivileged user has no personId and checkAccess is false", async () => {
    const { controller } = makeController({ groups: [], counts: [] });
    actAs(controller, { churchId: "c1", id: "u1", checkAccess: () => false });
    const result = (await controller.postCheckin(req(memberVisit()), res)) as CheckinResult;
    assert.equal(result.status, 401);
  });
});

describe("self check-in household scoping", () => {
  const memberAu = { churchId: "c1", id: "u1", personId: "p1", checkAccess: () => false };
  const asMember = (controller: VisitController) => {
    actAs(controller, memberAu);
  };

  it("403s postCheckin when a submitted visit targets another household", async () => {
    const { controller, repos } = makeController({ groups: [], counts: [] });
    asMember(controller);
    const body: Visit[] = [{ personId: "p2", checkinType: "member", visitSessions: [] }];
    const result = (await controller.postCheckin(req(body), res)) as CheckinResult;
    assert.equal(result.status, 403);
    assert.equal(repos.visit.save.mock.callCount(), 0);
  });

  it("strips volunteer status and forces checkedInById on self check-in", async () => {
    const { controller, repos } = makeController({ groups: [], counts: [] });
    asMember(controller);
    const body: Visit[] = [{ personId: "p1", checkinType: "volunteer", checkedInById: "someoneElse", visitSessions: [] }];
    await controller.postCheckin(req(body), res);
    const saved = repos.visit.save.mock.calls[0].arguments[0];
    assert.equal(saved.checkinType, undefined);
    assert.equal(saved.checkedInById, "p1");
  });

  it("keeps the kiosk's checked-in-by adult when they are a person in the church", async () => {
    const { controller, repos } = makeController({ groups: [], counts: [] });
    const body = memberVisit();
    body[0].checkedInById = "mom";
    await controller.postCheckin(req(body), res);
    assertCalledWith(gateway.loadPeople, "c1", ["mom"]);
    assert.equal(repos.visit.save.mock.calls[0].arguments[0].checkedInById, "mom");
  });

  it("drops a kiosk checked-in-by id that is not a person in the church", async () => {
    const { controller, repos } = makeController({ groups: [], counts: [] });
    const body = memberVisit();
    body[0].checkedInById = "outsider";
    await controller.postCheckin(req(body), res);
    assert.notEqual(repos.visit.save.mock.callCount(), 0);
    assert.equal(repos.visit.save.mock.calls[0].arguments[0].checkedInById, undefined);
  });

  it("allows getCheckin for the member's own household", async () => {
    const { controller } = makeController();
    asMember(controller);
    const result = await controller.getCheckin(req(null), res);
    assert.deepEqual(result, []);
  });

  it("403s getCheckin when querying outside the household", async () => {
    const { controller } = makeController();
    asMember(controller);
    const result = (await controller.getCheckin(asReq({ query: { serviceId: "s1", peopleIds: "p1,p2" } }), res)) as CheckinResult;
    assert.equal(result.status, 403);
  });

  it("skips the household check for staff/kiosk callers", async () => {
    const { controller } = makeController();
    actAs(controller, { churchId: "c1", id: "u1", checkAccess: () => true });
    const result = await controller.getCheckin(asReq({ query: { serviceId: "s1", peopleIds: "p2,p3" } }), res);
    assert.deepEqual(result, []);
    assert.equal(gateway.loadHouseholdPeople.mock.callCount(), 0);
  });
});

describe("check-in with a visit session whose session row is gone", () => {
  // Production: POST /attendance/visits/checkin 500'd reading vs.session.serviceTimeId after a client re-posted
  // the visits GET /checkin returned, which included a visitSession with no matching session (NULL or deleted sessionId).
  const today = new Date();
  const visits = () => [{ id: "v1", personId: "p1", visitDate: today, securityCode: "ABCD" }];
  const visitSessions = () => [{ id: "vs1", visitId: "v1", sessionId: "sess1" }, { id: "vs2", visitId: "v1", sessionId: null }];

  it("getCheckin leaves out visit sessions it cannot attach a session to", async () => {
    const { controller } = makeController({ visits: visits(), visitSessions: visitSessions(), sessions: [{ id: "sess1", serviceTimeId: "st1", groupId: "g1" }] });
    const result = (await controller.getCheckin(req(null), res)) as Visit[];
    assert.equal(result.length, 1);
    assert.equal(result[0].visitSessions.length, 1);
    assert.equal(result[0].visitSessions[0].session.serviceTimeId, "st1");
  });

  it("postCheckin answers 400 for a visit session without a session, and saves nothing", async () => {
    const { controller, repos } = makeController();
    const result = (await controller.postCheckin(req([{ personId: "p1", checkinType: "member", visitSessions: [{ sessionId: "gone" }] }]), res)) as CheckinResult;
    assert.equal(result.status, 400);
    assert.equal(repos.visit.save.mock.callCount(), 0);
    assert.equal(repos.session.save.mock.callCount(), 0);
  });
});

describe("staffed station", () => {
  it("denies the dashboard and room moves without staff rights", async () => {
    const { controller } = makeController({ au: { churchId: "c1", id: "u1", checkAccess: () => false } });
    assert.deepEqual(await controller.station(asReq({}), res), { obj: {}, status: 403 });
    assert.deepEqual(await controller.move(asReq({}), res), { obj: {}, status: 403 });
  });

  it("rejects a move when the active visit no longer exists", async () => {
    const { controller, repos } = makeController();
    Object.assign(repos.visit, { loadActiveTodayByPeople: async () => [] });
    const body = { personId: "p1", visitId: "v1", linkId: "l1", sessionId: "s1", groupId: "g2" };
    assert.deepEqual(await controller.move(asReq({ body }), res), { obj: {}, status: 409 });
  });

  it("rejects a full destination before saving a new session", async () => {
    const { controller, repos } = makeController({
      visitSessions: [{ id: "l1", visitId: "v1", sessionId: "s1" }],
      sessions: [{ id: "s1", groupId: "g1", serviceTimeId: "t1" }],
      groups: [{ id: "g2", name: "Full", capacity: 1, checkinClosed: false }],
      counts: [{ groupId: "g2", total: 1, volunteers: 0, guests: 0 }]
    });
    Object.assign(repos.visit, { loadActiveTodayByPeople: async () => [{ id: "v1", personId: "p1" }] });
    Object.assign(repos, { groupServiceTime: { loadByServiceTimeIds: async () => [{ groupId: "g2" }] } });
    const body = { personId: "p1", visitId: "v1", linkId: "l1", sessionId: "s1", groupId: "g2" };
    const result = await controller.move(asReq({ body }), res) as { status: number };
    assert.equal(result.status, 409);
    assert.equal(repos.session.save.mock.callCount(), 0);
  });
});
