import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
const load = mock.fn();
const loadForReminder = mock.fn();
mock.module("../../../../shared/infrastructure/RepoManager.js", { exports: { RepoManager: { getRepos: mock.fn(async () => ({ plan: { load }, assignment: { loadForReminder } })) } } });

const loadChurch = mock.fn(async () => ({ subDomain: "demo", name: "Demo Church" }));
const loadPeople = mock.fn(async () => [{ id: "p1", displayName: "Pat Smith" }, { id: "p2", displayName: "Sam Lee" }]);
mock.module("../../../../shared/modules/index.js", { exports: { getMembershipModuleGateway: () => ({ loadChurch, loadPeople }) } });

const Environment: { supportEmail: string; doingApi: string; jwtSecret: string; b1AppRoot?: string } = { supportEmail: "support@test", doingApi: "https://api.test/doing", jwtSecret: "test-secret" };
mock.module("../../../../shared/helpers/Environment.js", { exports: { Environment } });

const { PlanReminderEmailHelper } = await import("../PlanReminderEmailHelper.js");

describe("PlanReminderEmailHelper.build", () => {
  beforeEach(() => {
    for (const fn of [load, loadForReminder, loadChurch, loadPeople]) fn.mock.resetCalls();
    load.mock.mockImplementation(async () => ({ id: "plan1", churchId: "c1", name: "Sunday AM", serviceDate: "2026-07-01", notes: "Wear blue" }));
    loadForReminder.mock.mockImplementation(async () => [
      { id: "a1", personId: "p1", status: "Accepted", positionName: "Guitar" },
      { id: "a2", personId: "p2", status: "Unconfirmed", positionName: "Usher" }
    ]);
  });

  it("renders positions, notes and custom message; unconfirmed gets Accept+Decline token links, confirmed does not", async () => {
    const emails = await PlanReminderEmailHelper.build("c1", "plan1", ["p1", "p2"], "Arrive 30 min early");

    assert.deepEqual(Object.keys(emails).sort(), ["p1", "p2"]);
    assert.equal(emails.p1.subject, "Serving Reminder: Sunday AM");

    // Unconfirmed p2: both action buttons, each carrying a token; positions, notes, custom message present.
    const p2 = emails.p2.html;
    const accepts = p2.match(/\/assignments\/public\/respond\?token=/g) || [];
    assert.equal(accepts.length, 2); // Accept + Decline
    assert.ok(p2.includes(">Accept<"));
    assert.ok(p2.includes(">Decline<"));
    assert.ok(p2.includes("Usher"));
    assert.ok(p2.includes("Wear blue")); // plan notes
    assert.ok(p2.includes("Arrive 30 min early")); // custom message

    // Confirmed p1: no token buttons.
    assert.ok(!emails.p1.html.includes("public/respond"));
    assert.ok(emails.p1.html.includes("Guitar"));
  });

  it("only builds emails for the requested personIds", async () => {
    const emails = await PlanReminderEmailHelper.build("c1", "plan1", ["p1"], undefined);
    assert.deepEqual(Object.keys(emails), ["p1"]);
    assert.ok(!emails.p1.html.includes("Arrive 30 min early")); // no custom message passed
  });

  it("links to the real plan route, not the non-existent /my/plans", async () => {
    const emails = await PlanReminderEmailHelper.build("c1", "plan1", ["p1"], undefined);
    assert.ok(emails.p1.html.includes("https://demo.b1.church/mobile/plans/plan1"));
    assert.ok(!emails.p1.html.includes("/my/plans"));
  });

  it("links to the install's own member site when B1APP_ROOT is a bare origin (self-hosted)", async () => {
    Environment.b1AppRoot = "https://mychurch.example.org/";
    try {
      const emails = await PlanReminderEmailHelper.build("c1", "plan1", ["p1"], undefined);
      assert.ok(emails.p1.html.includes("https://mychurch.example.org/mobile/plans/plan1"));
      assert.ok(!emails.p1.html.includes("b1.church"));
    } finally {
      delete Environment.b1AppRoot;
    }
  });

  it("returns an empty map when the plan is missing", async () => {
    load.mock.mockImplementation(async () => null);
    const emails = await PlanReminderEmailHelper.build("c1", "missing", ["p1"], undefined);
    assert.deepEqual(emails, {});
  });
});
