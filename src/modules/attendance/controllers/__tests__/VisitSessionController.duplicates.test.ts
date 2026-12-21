import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";

// Issue #1848: marking a person present must not add a second record when they are
// already recorded for the session on another of that day's visits, and unchecking
// them must clear every record they have for the session.

mock.module("../AttendanceBaseController.js", { exports: { AttendanceBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../../../shared/helpers/index.js", { exports: { Permissions: { attendance: { edit: "e" } }, Environment: {} } });
mock.module("../../../../shared/modules/index.js", { exports: { getMembershipModuleGateway: () => ({ loadPeople: mock.fn(async () => []) }) } });
mock.module("../../../../shared/webhooks/index.js", { exports: { WebhookDispatcher: { emit: mock.fn() } } });
mock.module("axios", { exports: { default: { post: mock.fn() } } });

const { VisitSessionController } = await import("../VisitSessionController.js");

const asReq = (r: Partial<express.Request>) => r as express.Request;
const res = {} as express.Response;

// p1 has two visits on the session date. loadForSessionPerson returns only the first
// (v1); the records passed in may sit on either visit.
function makeController(records: { id: string; visitId: string; sessionId: string }[]) {
  const remaining = [...records];
  const repos = {
    session: { load: mock.fn(async () => ({ id: "s1", groupId: "g1", serviceTimeId: null, sessionDate: new Date("2026-12-13") })) },
    serviceTime: { load: mock.fn() },
    visit: {
      loadForSessionPerson: mock.fn(async () => ({ id: "v1", personId: "p1" })),
      save: mock.fn(async (v: object) => ({ ...v, id: "vNew" })),
      delete: mock.fn(async () => {})
    },
    visitSession: {
      loadByVisitIdSessionId: mock.fn(async (_c: string, visitId: string, sessionId: string) => remaining.find((r) => r.visitId === visitId && r.sessionId === sessionId) || null),
      loadForSessionPersonAll: mock.fn(async () => remaining.filter((r) => r.sessionId === "s1")),
      loadByVisitId: mock.fn(async (_c: string, visitId: string) => remaining.filter((r) => r.visitId === visitId)),
      save: mock.fn(async (vs: object) => vs),
      delete: mock.fn(async (_c: string, id: string) => { remaining.splice(remaining.findIndex((r) => r.id === id), 1); })
    }
  };
  const au = { churchId: "c1", id: "u1", leaderGroupIds: [] as string[], checkAccess: () => true };
  const controller = Object.assign(new VisitSessionController(), {
    repos,
    actionWrapper: (_req: unknown, _res: unknown, action: (user: typeof au) => Promise<unknown>) => action(au),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return { controller, repos, remaining };
}

describe("VisitSessionController duplicate records (#1848)", () => {
  it("does not add a record when the person is already recorded on another visit", async () => {
    const { controller, repos } = makeController([{ id: "vs2", visitId: "v2", sessionId: "s1" }]);
    await controller.log(asReq({ body: { personId: "p1", visitSessions: [{ sessionId: "s1" }] } }), res);
    assert.equal(repos.visitSession.save.mock.callCount(), 0);
    assert.equal(repos.visit.save.mock.callCount(), 0);
  });

  it("still records a person who has no record for the session", async () => {
    const { controller, repos } = makeController([]);
    await controller.log(asReq({ body: { personId: "p1", visitSessions: [{ sessionId: "s1" }] } }), res);
    assert.equal(repos.visitSession.save.mock.callCount(), 1);
  });

  it("unchecking clears every record the person has for the session", async () => {
    const { controller, remaining, repos } = makeController([
      { id: "vs2", visitId: "v2", sessionId: "s1" },
      { id: "vs3", visitId: "v2", sessionId: "s1" },
      { id: "vs4", visitId: "v1", sessionId: "s1" }
    ]);
    await controller.deleteSessionPerson("", asReq({ query: { personId: "p1", sessionId: "s1" } }), res);
    assert.deepEqual(remaining, []);
    const deletedVisits = repos.visit.delete.mock.calls.map((c) => c.arguments[1]).sort();
    assert.deepEqual(deletedVisits, ["v1", "v2"]);
  });
});
