import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import { assertObjectContains, objectContains } from "../../../__tests__/assertHelpers.js";
import type { ServiceTime, Session, Visit, VisitSession } from "../../../modules/attendance/models/index.js";

const RepoManager = { getRepos: mock.fn() };
const WebhookDispatcher = { emit: mock.fn(async () => undefined) };
const CheckinTimeZoneHelper = { load: mock.fn(async () => () => "America/Chicago") };
mock.module("../../infrastructure/KyselyPool.js", { exports: { KyselyPool: { getDb: mock.fn() } } });
mock.module("../../infrastructure/RepoManager.js", { exports: { RepoManager } });
mock.module("../../webhooks/WebhookDispatcher.js", { exports: { WebhookDispatcher } });
mock.module("../../../modules/attendance/helpers/CheckinTimeZoneHelper.js", { exports: { CheckinTimeZoneHelper } });

const { getAttendanceModuleGateway } = await import("../AttendanceModuleGateway.js");

// Sunday night service, 6:30–7:45pm church time (America/Chicago).
const sundayNight = { id: "st1", serviceId: "s1", dayOfWeek: 0, startTime: "18:30", endTime: "19:45" };
const during = new Date("2026-10-25T23:50:00Z"); // Sunday 6:50pm CDT
const after = new Date("2026-10-26T02:00:00Z"); // Sunday 9:00pm CDT

function fakeRepos(serviceTimes: Partial<ServiceTime>[]) {
  const sessions: Session[] = [];
  const visits: Visit[] = [];
  const visitSessions: VisitSession[] = [];
  let n = 0;
  const repos = {
    groupServiceTime: { loadWithServiceNames: mock.fn(async () => serviceTimes.map((st) => ({ groupId: "g1", serviceTimeId: st.id }))) },
    serviceTime: { loadByIds: mock.fn(async () => serviceTimes) },
    service: { loadAll: mock.fn(async (): Promise<unknown[]> => []) },
    session: {
      loadByGroupServiceTimeDate: mock.fn(async (_c: string, groupId: string, serviceTimeId: string, date: Date) =>
        sessions.find((s) => s.groupId === groupId && s.serviceTimeId === serviceTimeId && s.sessionDate.getTime() === date.getTime()) || null),
      save: mock.fn(async (s: Session) => { s.id = "sess" + ++n; sessions.push(s); return s; })
    },
    visit: {
      loadByServiceDatePeopleIds: mock.fn(async (_c: string, serviceId: string, date: Date, peopleIds: string[]) =>
        visits.filter((v) => v.serviceId === serviceId && v.visitDate.getTime() === date.getTime() && peopleIds.includes(v.personId))),
      save: mock.fn(async (v: Visit) => { if (!v.id) { v.id = "v" + ++n; visits.push(v); } return v; })
    },
    visitSession: {
      loadByVisitIdSessionId: mock.fn(async (_c: string, visitId: string, sessionId: string) => visitSessions.find((vs) => vs.visitId === visitId && vs.sessionId === sessionId) || null),
      save: mock.fn(async (vs: VisitSession) => { vs.id = "vs" + ++n; visitSessions.push(vs); return vs; })
    }
  };
  RepoManager.getRepos.mock.mockImplementation(async () => repos);
  return { repos, sessions, visits, visitSessions };
}

describe("AttendanceModuleGateway.recordAttendance", () => {
  beforeEach(() => {
    for (const fn of [RepoManager.getRepos, WebhookDispatcher.emit, CheckinTimeZoneHelper.load]) fn.mock.resetCalls();
  });

  it("marks the person present for the group's service time that is under way", async () => {
    const { sessions, visits, visitSessions } = fakeRepos([sundayNight]);
    const count = await getAttendanceModuleGateway().recordAttendance("c1", "p1", "g1", during);
    assert.equal(count, 1);
    assert.equal(sessions.length, 1);
    assertObjectContains(sessions[0], { churchId: "c1", groupId: "g1", serviceTimeId: "st1" });
    // The church-local date (Sunday), not the UTC date of the submission.
    assert.deepEqual([sessions[0].sessionDate.getFullYear(), sessions[0].sessionDate.getMonth(), sessions[0].sessionDate.getDate()], [2026, 9, 25]);
    assert.equal(visits.length, 1);
    assertObjectContains(visits[0], { churchId: "c1", personId: "p1", serviceId: "s1", groupId: "g1" });
    assert.equal(visitSessions.length, 1);
    assertObjectContains(visitSessions[0], { visitId: visits[0].id, sessionId: sessions[0].id });
    const emits = WebhookDispatcher.emit.mock.calls.map((c) => c.arguments as unknown[]);
    assert.ok(emits.some((a) => a.length === 3 && a[0] === "c1" && a[1] === "attendance.recorded" && objectContains(a[2], { personId: "p1" })), JSON.stringify(emits));
  });

  it("records nothing when no scheduled service time is under way", async () => {
    const { sessions, visits } = fakeRepos([sundayNight]);
    assert.equal(await getAttendanceModuleGateway().recordAttendance("c1", "p1", "g1", after), 0);
    assert.equal(sessions.length, 0);
    assert.equal(visits.length, 0);
  });

  it("never treats an unscheduled service time as under way", async () => {
    const { visits } = fakeRepos([{ id: "st2", serviceId: "s1", dayOfWeek: null, startTime: null }]);
    assert.equal(await getAttendanceModuleGateway().recordAttendance("c1", "p1", "g1", during), 0);
    assert.equal(visits.length, 0);
  });

  it("does not count the same person twice when it runs again", async () => {
    const { sessions, visits, visitSessions } = fakeRepos([sundayNight]);
    await getAttendanceModuleGateway().recordAttendance("c1", "p1", "g1", during);
    assert.equal(await getAttendanceModuleGateway().recordAttendance("c1", "p1", "g1", during), 1);
    assert.equal(sessions.length, 1);
    assert.equal(visits.length, 1);
    assert.equal(visitSessions.length, 1);
    assert.equal(WebhookDispatcher.emit.mock.callCount(), 2); // session.created + one attendance.recorded
  });

  it("honors the check-in open minutes before the start", async () => {
    const { visits } = fakeRepos([{ ...sundayNight, checkinOpenMinutes: 30 }]);
    const early = new Date("2026-10-25T23:10:00Z"); // 6:10pm CDT
    assert.equal(await getAttendanceModuleGateway().recordAttendance("c1", "p1", "g1", early), 1);
    assert.equal(visits.length, 1);
  });
});
