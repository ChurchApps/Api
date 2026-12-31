import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type express from "express";
import { DummyDriver, Kysely, MysqlAdapter, MysqlIntrospector, MysqlQueryCompiler } from "kysely";
import type { AuthenticatedUser } from "@churchapps/apihelper";
import type { Repos } from "../../repositories/index.js";
import { assertCalledWith, assertContainsEqual, assertObjectContains } from "../../../../__tests__/assertHelpers.js";

mock.module("../DoingBaseController.js", { exports: { DoingBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
// Permissions is imported by AssignmentController but unused here (jest gave undefined).
mock.module("../../../../shared/helpers/index.js", { exports: { PlanAuth: { canEditPosition: async () => true }, Permissions: undefined } });
mock.module("../../../../shared/events/InternalEventBus.js", { exports: { InternalEventBus: { publish: mock.fn() } } });
mock.module("../../../../shared/helpers/HouseholdAccess.js", { exports: { HouseholdAccess: {} } });
mock.module("../../helpers/PlanHelper.js", { exports: { PlanHelper: {} } });
mock.module("../../helpers/SignupDeadlineHelper.js", { exports: { SignupDeadlineHelper: {} } });
mock.module("../../helpers/ReminderTokenHelper.js", { exports: { ReminderTokenHelper: {} } });
mock.module("../../../../shared/helpers/Environment.js", { exports: { Environment: { jwtSecret: "synthetic-test-secret", b1AppRoot: "https://{subdomain}.b1.church" } } });
const settings = new Map<string, string>();
mock.module("../../../../shared/modules/index.js", {
  exports: {
    getMembershipModuleGateway: () => ({
      loadSetting: async (churchId: string, key: string) => settings.get(churchId + "|" + key) ?? null,
      saveSetting: async (churchId: string, key: string, value: string) => { settings.set(churchId + "|" + key, value); },
      loadChurch: async () => ({ id: "c1", name: "Grace", subDomain: "grace" })
    })
  }
});
const getDb = mock.fn((): unknown => undefined);
mock.module("../../db/index.js", { exports: { getDb } });
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: { shortId: () => "gen_id" } } });

const { AssignmentRepo } = await import("../../repositories/AssignmentRepo.js");
const { ServingFeedTokenHelper } = await import("../../helpers/ServingFeedTokenHelper.js");
const { ServingFeedHelper } = await import("../../helpers/ServingFeedHelper.js");
const { AssignmentController } = await import("../AssignmentController.js");

const req = (r: Partial<express.Request>) => r as express.Request;
const rows = [
  { assignmentId: "a1", positionName: "Usher", categoryName: "Hospitality", planId: "plan1", planName: "Sunday AM", serviceDate: "2030-04-07" },
  { assignmentId: "a2", positionName: "Drums", categoryName: "Band", planId: "plan2", planName: "Easter", serviceDate: "2030-04-14" }
];
const times = [
  { id: "t1", planId: "plan1", displayName: "9am", startTime: new Date(Date.UTC(2030, 3, 7, 14)), endTime: new Date(Date.UTC(2030, 3, 7, 15, 30)), teams: "Hospitality,Band", serviceTimeType: "service" },
  { id: "t2", planId: "plan1", displayName: "Band rehearsal", startTime: new Date(Date.UTC(2030, 3, 7, 12)), teams: "Band", serviceTimeType: "rehearsal" }
];

function fixture() {
  const repos = { assignment: { loadAcceptedForFeed: mock.fn(async (..._args: unknown[]) => rows) }, time: { loadByPlanIds: mock.fn(async () => times) } };
  class TestController extends AssignmentController {
    protected async getRepos<T>(): Promise<T> { return repos as T; }
  }
  const controller = new TestController();
  controller.repos = Object.assign({} as Repos, repos);
  controller.actionWrapper = async (_r, _s, action) => action({ churchId: "c1", personId: "p1" } as AuthenticatedUser);
  const status = mock.fn(function (this: express.Response, ..._args: unknown[]) { return this; });
  const send = mock.fn((..._args: unknown[]): unknown => undefined);
  const set = mock.fn((..._args: unknown[]): unknown => undefined);
  const response = Object.assign({} as express.Response, { status, send, set });
  return { controller, repos, response, status, send, set };
}

beforeEach(() => settings.clear());

describe("ServingFeedTokenHelper", () => {
  it("issues an opaque token that only verifies for the same church and person", async () => {
    const token = await ServingFeedTokenHelper.create("c1", "p1");
    assert.ok(!token.includes("p1"));
    assert.ok(token.length >= 43);
    assert.equal(await ServingFeedTokenHelper.verify("c1", "p1", token), true);
    assert.equal(await ServingFeedTokenHelper.verify("c1", "p2", token), false);
    assert.equal(await ServingFeedTokenHelper.verify("c2", "p1", token), false);
    assert.equal(await ServingFeedTokenHelper.verify("c1", "p1", token.slice(0, -1) + (token.endsWith("A") ? "B" : "A")), false);
    assert.equal(await ServingFeedTokenHelper.verify("c1", "p1", ["x"]), false);
    assert.equal(await ServingFeedTokenHelper.verify("c1", "p1", "p1"), false);
  });

  it("invalidates the old link on reset", async () => {
    const old = await ServingFeedTokenHelper.create("c1", "p1");
    const fresh = await ServingFeedTokenHelper.reset("c1", "p1");
    assert.notEqual(fresh, old);
    assert.equal(await ServingFeedTokenHelper.verify("c1", "p1", old), false);
    assert.equal(await ServingFeedTokenHelper.verify("c1", "p1", fresh), true);
    assert.equal(await ServingFeedTokenHelper.create("c1", "p1"), fresh);
  });
});

describe("serving calendar feed endpoint", () => {
  it("serves only the signed-in person's own accepted assignments for a valid link", async () => {
    const f = fixture();
    const link = await f.controller.getMyCalendar(req({}), f.response) as { churchId: string; personId: string; token: string };
    assert.equal(typeof link.token, "string");
    assert.deepEqual(link, { churchId: "c1", personId: "p1", token: link.token });
    await f.controller.calendarFeed(req({ query: { churchId: "c1", personId: "p1", token: link.token } }), f.response);
    assertCalledWith(f.repos.assignment.loadAcceptedForFeed, "c1", "p1");
    assertCalledWith(f.set, "Content-Type", "text/calendar");
    const body = (f.send.mock.calls[0].arguments[0] as string).replace(/\r\n[ \t]/g, "");
    assert.ok(body.includes("BEGIN:VCALENDAR"));
    assert.ok(body.includes("SUMMARY:Usher · Sunday AM"));
    assert.ok(body.includes("SUMMARY:Drums · Easter"));
    assert.ok(body.includes("https://grace.b1.church/mobile/plans/plan1"));
    assert.ok(body.includes("X-WR-CALNAME:Serving at Grace"));
  });

  const badTokens: [string, (t: string) => string, string][] = [
    ["tampered", (t: string) => t.slice(0, -2) + "zz", "p1"],
    ["someone else's", (t: string) => t, "p2"],
    ["missing", () => "", "p1"]
  ];
  for (const [label, mutate, personId] of badTokens) {
    it(`rejects a ${label} token with 401 before loading any assignments`, async () => {
      const f = fixture();
      const token = await ServingFeedTokenHelper.create("c1", "p1");
      await f.controller.calendarFeed(req({ query: { churchId: "c1", personId, token: mutate(token) } }), f.response);
      assertCalledWith(f.status, 401);
      assert.equal(f.repos.assignment.loadAcceptedForFeed.mock.callCount(), 0);
    });
  }

  it("stops serving the old link after Reset link", async () => {
    const f = fixture();
    const old = (await f.controller.getMyCalendar(req({}), f.response) as { token: string }).token;
    const fresh = (await f.controller.resetMyCalendar(req({}), f.response) as { token: string }).token;
    await f.controller.calendarFeed(req({ query: { churchId: "c1", personId: "p1", token: old } }), f.response);
    assertCalledWith(f.status, 401);
    await f.controller.calendarFeed(req({ query: { churchId: "c1", personId: "p1", token: fresh } }), f.response);
    assert.equal(f.repos.assignment.loadAcceptedForFeed.mock.callCount(), 1);
  });
});

describe("AssignmentRepo.loadAcceptedForFeed", () => {
  it("selects only the person's accepted assignments on published plans in the church, without other people's data", async () => {
    const compiled: { sql: string; parameters: readonly unknown[] }[] = [];
    const db = new Kysely<Record<string, never>>({
      dialect: { createAdapter: () => new MysqlAdapter(), createDriver: () => new DummyDriver(), createIntrospector: (d) => new MysqlIntrospector(d), createQueryCompiler: () => new MysqlQueryCompiler() },
      log: (e) => { compiled.push(e.query); }
    });
    getDb.mock.mockImplementation(() => db);
    await new AssignmentRepo().loadAcceptedForFeed("c1", "p1");
    const { sql, parameters } = compiled[0];
    assert.match(sql, /`a`\.`churchId` = \?/);
    assert.match(sql, /`a`\.`personId` = \?/);
    assert.match(sql, /`a`\.`status` = \?/);
    assert.match(sql, /`pl`\.`prepared`/);
    for (const p of ["c1", "p1", "Accepted"]) assertContainsEqual(parameters, p);
    assert.doesNotMatch(sql, /personId`? as|displayName|notes/i);
  });
});

describe("ServingFeedHelper.buildEvents", () => {
  it("uses the team's service times and falls back to an all-day event", () => {
    const events = ServingFeedHelper.buildEvents(rows, times, (id) => "https://x.example/" + id);
    assert.equal(events.length, 2);
    assertObjectContains(events[0], { uid: "a1-t1@b1.church", start: times[0].startTime.getTime(), end: times[0].endTime.getTime(), title: "Usher · Sunday AM" });
    assertObjectContains(events[1], { uid: "a2@b1.church", start: [2030, 4, 14], end: [2030, 4, 15], title: "Drums · Easter" });
  });
});
