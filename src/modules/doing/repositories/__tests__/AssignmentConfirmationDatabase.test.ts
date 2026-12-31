import "reflect-metadata";
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it, mock } from "node:test";
import { sql } from "kysely";
import { sqliteFixture } from "../../../../__tests__/sqliteFixture.spec.js";
import type { DoingDatabase } from "../../db/DatabaseTypes.js";
import type { Repos } from "../Repos.js";

const getDbMock = mock.fn((): unknown => undefined);
mock.module("../../../../shared/infrastructure/KyselyPool.js", { exports: { KyselyPool: { getDb: getDbMock } } });
// The undefined entries here and below are stubs for names the loaded files import (Jest left them undefined).
mock.module("@churchapps/apihelper", {
  exports: {
    CurrencyHelper: undefined,
    UniqueIdHelper: { shortId: () => Math.random().toString(36).slice(2, 13) },
    DateHelper: { toMysqlDateOnly: (d: Date) => new Date(d).toISOString().slice(0, 10), addDays: (date: Date, days: number) => new Date(date.getTime() + days * 86400000), toMysqlDate: (d: Date) => new Date(d).toISOString().slice(0, 19).replace("T", " ") }
  }
});
const send = mock.fn(async (..._args: unknown[]) => "sent");
mock.module("../../../../shared/infrastructure/index.js", { exports: { RepoManager: { getRepos: mock.fn() } } });
mock.module("../../../../shared/modules/index.js", {
  exports: {
    getAttendanceModuleGateway: undefined,
    getGivingModuleGateway: undefined,
    getMembershipModuleGateway: () => ({
      loadParents: async (): Promise<never[]> => [],
      loadPerson: async (_c: string, id: string) => ({ id, displayName: "Sample Volunteer", email: "volunteer@example.test" }),
      loadChurch: async () => ({ name: "Sample Church", timeZone: "UTC" }),
      loadGroupLeaderPersonIds: async (): Promise<string[]> => []
    }),
    getMessagingModuleGateway: () => ({ sendServingWorkflowMessage: (...args: unknown[]) => send(...args) })
  }
});
mock.module("../../../../shared/helpers/NotificationService.js", { exports: { NotificationService: { createNotifications: async (): Promise<never[]> => [] } } });
mock.module("../../../../shared/helpers/Environment.js", { exports: { Environment: { jwtSecret: "synthetic-test-secret", doingApi: "http://localhost/doing" } } });
mock.module("../../helpers/ConjunctionHelper.js", { exports: { ConjunctionHelper: { personMatchesStepRoute: async () => false } } });
const { AssignmentWorkflowHelper } = await import("../../helpers/AssignmentWorkflowHelper.js");
const { WorkflowHelper } = await import("../../helpers/WorkflowHelper.js");
const { WorkflowTemplates } = await import("../../helpers/WorkflowTemplates.js");
const { TimeRepo } = await import("../TimeRepo.js");
const { PlanRepo } = await import("../PlanRepo.js");
const { PositionRepo } = await import("../PositionRepo.js");
const { WorkflowRepo } = await import("../WorkflowRepo.js");
const { WorkflowStepRepo } = await import("../WorkflowStepRepo.js");
const { WorkflowStepActionRepo } = await import("../WorkflowStepActionRepo.js");
const { WorkflowStepRouteRepo } = await import("../WorkflowStepRouteRepo.js");
const { TaskRepo } = await import("../TaskRepo.js");
const { AssignmentRepo } = await import("../AssignmentRepo.js");
describe("assignment confirmation repositories (SQLite)", () => {
  const db = sqliteFixture<DoingDatabase>("doing");
  const tasks = new TaskRepo();
  const assignments = new AssignmentRepo();
  before(async () => {
    getDbMock.mock.mockImplementation(() => db);
    await sql`insert into plans (id, churchId, name, serviceDate, prepared) values ('plan1', 'c1', 'Sample service', '2030-04-07', 0)`.execute(db);
    await sql`insert into positions (id, churchId, planId, name) values ('pos1', 'c1', 'plan1', 'Greeter')`.execute(db);
  }, { timeout: 180000 });
  after(() => db.destroy());
  beforeEach(async () => { await db.deleteFrom("tasks").execute(); await db.deleteFrom("assignments").execute(); });

  it("scopes issuance by church and never enrolls through ordinary saves", async () => {
    const a = await assignments.save({ churchId: "c1", personId: "p1", positionId: "pos1", status: "Unconfirmed", confirmationWorkflowId: "forged" });
    assert.equal((await assignments.load("c1", a.id)).confirmationWorkflowId, null);
    await assignments.issueConfirmation("c2", a.id, "wf1");
    assert.equal((await assignments.load("c1", a.id)).confirmationWorkflowId, null);
    await Promise.all([assignments.issueConfirmation("c1", a.id, "wf1"), assignments.issueConfirmation("c1", a.id, "wf2")]);
    assert.ok(["wf1", "wf2"].includes((await assignments.load("c1", a.id)).confirmationWorkflowId));
    assert.equal((await assignments.loadIssuedConfirmations()).length, 1);
  });

  it("replaces a person with a fresh request in the same slot", async () => {
    const old = await assignments.save({ churchId: "c1", personId: "p1", positionId: "pos1", status: "Accepted", notified: new Date(), autofillRunId: "run1" });
    const saved = await assignments.replacePerson(await assignments.load("c1", old.id), { ...old, personId: "p2" });
    assert.equal(await assignments.load("c1", old.id), null);
    const row = await assignments.load("c1", saved.id);
    assert.deepEqual([row.personId, row.positionId, row.status, row.notified, row.autofillRunId, row.confirmationWorkflowId], ["p2", "pos1", "Unconfirmed", null, null, null]);
  });

  it("serializes request execution across connections and releases the lock after failure", async () => {
    let unlock: () => void;
    let entered: () => void;
    const ready = new Promise<void>((resolve) => { entered = resolve; });
    const release = new Promise<void>((resolve) => { unlock = resolve; });
    const first = tasks.withAssignmentLock("c1", "a1", async () => { entered(); await release; return "first"; });
    await ready;
    assert.equal(await tasks.withAssignmentLock("c1", "a1", async () => "duplicate"), null);
    assert.equal(await tasks.withAssignmentLock("c2", "a1", async () => "other church"), "other church");
    unlock(); assert.equal(await first, "first");
    await assert.rejects(tasks.withAssignmentLock("c1", "a1", async () => { throw new Error("failure"); }), (e: Error) => e.message.includes("failure"));
    assert.equal(await tasks.withAssignmentLock("c1", "a1", async () => "retry"), "retry");
  });

  it("runs independent assignments concurrently", async () => {
    let entered = 0;
    let bothReady: () => void;
    const ready = new Promise<void>((resolve) => { bothReady = resolve; });
    const run = (id: string) => tasks.withAssignmentLock("c1", id, async () => {
      if (++entered === 2) bothReady();
      await ready;
      return tasks.loadByFollowupKey("c1", id);
    });
    assert.deepEqual(await Promise.all([run("one"), run("two")]), [null, null]);
  });

  it("preserves the task number and creation time when rescheduling an assignment", async () => {
    const task = await tasks.save({ churchId: "c1", title: "Contact volunteer", status: "Open", pinnedAssignment: true });
    const created = await tasks.load("c1", task.id);
    const dueDate = new Date("2030-04-08T09:00:00Z");
    await tasks.save({ ...task, dateCreated: new Date(0), taskNumber: 99, dueDate, pinnedAssignment: false });
    const updated = await tasks.load("c1", task.id);
    assert.equal(updated.taskNumber, created.taskNumber);
    assert.deepEqual(updated.dateCreated, created.dateCreated);
    assert.equal(new Date(updated.dueDate).getTime(), dueDate.getTime());
    assert.equal(!!updated.pinnedAssignment, false);
  });

  it("enforces one case key and prevents stale saves from reopening a closed card", async () => {
    const task = await tasks.save({ churchId: "c1", taskType: "card", assignmentId: "a1", followupKey: "a1", status: "Open", data: "{}" });
    await assert.rejects(tasks.save({ churchId: "c1", assignmentId: "a1", followupKey: "a1", status: "Open" }));
    await tasks.save({ ...task, status: "Closed", dateClosed: new Date() });
    await tasks.save({ ...task, status: "Open" });
    assert.equal((await tasks.load("c1", task.id)).status, "Closed");
    assert.equal(await tasks.loadByFollowupKey("c2", "a1"), null);
  });

  it("hands only accepted workflow requests to service reminders and preserves legacy unconfirmed reminders", async () => {
    for (const [id, status, workflow] of [["a1", "Unconfirmed", "wf1"], ["a2", "Accepted", "wf1"], ["a3", "Declined", "wf1"], ["a4", "Unconfirmed", null]]) {
      await db.insertInto("assignments").values({ id, churchId: "c1", personId: id, positionId: "pos1", status, confirmationWorkflowId: workflow }).execute();
    }
    assert.deepEqual((await assignments.loadForReminder("c1", "plan1")).map((a) => a.id).sort(), ["a2", "a4"]);
    assert.deepEqual(await assignments.loadForReminder("c2", "plan1"), []);
    await db.updateTable("plans").set({ prepared: true }).where("id", "=", "plan1").execute();
    assert.deepEqual(await assignments.loadForReminder("c1", "plan1"), []);
    await db.updateTable("plans").set({ prepared: false }).where("id", "=", "plan1").execute();
  });

  it("runs the editable default sequence through real repositories, waits, routing and response closure", async () => {
    send.mock.resetCalls();
    const repos = {
      time: new TimeRepo(),
      task: tasks,
      assignment: assignments,
      plan: new PlanRepo(),
      position: new PositionRepo(),
      workflow: new WorkflowRepo(),
      workflowStep: new WorkflowStepRepo(),
      workflowStepAction: new WorkflowStepActionRepo(),
      workflowStepRoute: new WorkflowStepRouteRepo()
    } as Repos;
    const workflow = await WorkflowHelper.createFromTemplate("c1", WorkflowTemplates.get("assignmentConfirmation"), undefined, repos);
    await db.updateTable("plans").set({ confirmationWorkflowId: workflow.id }).where("id", "=", "plan1").execute();
    const assignment = await assignments.save({ churchId: "c1", personId: "p1", positionId: "pos1", status: "Unconfirmed" });
    await Promise.all([AssignmentWorkflowHelper.issuePlan("c1", "plan1", repos), AssignmentWorkflowHelper.issuePlan("c1", "plan1", repos)]);
    let card = await tasks.loadByFollowupKey("c1", assignment.id);
    assert.equal(card.status, "Open"); assert.ok(card.snoozedUntil); assert.equal(send.mock.callCount(), 2);
    for (let i = 0; i < 2; i++) {
      await db.updateTable("tasks").set({ snoozedUntil: new Date(Date.now() - 10000) }).where("id", "=", card.id).execute();
      await WorkflowHelper.processSnoozed(repos);
    }
    card = await tasks.load("c1", card.id);
    const call = await repos.workflowStep.load("c1", card.stepId);
    assert.ok(call.name.includes("Call volunteer")); assert.ok(card.dueDate); assert.equal(send.mock.callCount(), 3);
    await db.updateTable("assignments").set({ status: "Accepted" }).where("id", "=", assignment.id).execute();
    await AssignmentWorkflowHelper.reconcileAssignment("c1", assignment.id, repos);
    card = await tasks.load("c1", card.id);
    assert.equal(card.status, "Closed"); assert.equal(JSON.parse(card.data).assignmentOutcome, "Accepted");
    await WorkflowHelper.processSnoozed(repos); assert.equal(send.mock.callCount(), 3);
    assert.ok((await assignments.loadForReminder("c1", "plan1")).map((a) => a.id).includes(assignment.id));
  });
});
