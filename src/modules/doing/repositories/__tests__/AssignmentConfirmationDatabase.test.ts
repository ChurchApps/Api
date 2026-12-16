/** Opt-in integration test. Uses only a disposable localhost MySQL database.
 * CONFIRMATION_TEST_MYSQL=1 CONFIRMATION_TEST_PORT=33307 yarn test src/modules/doing/repositories/__tests__/AssignmentConfirmationDatabase.test.ts
 */
import "reflect-metadata";
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it, mock } from "node:test";
import { Kysely, MysqlDialect, sql } from "kysely";
import { createPool } from "mysql2";
import type { DoingDatabase } from "../../db/DatabaseTypes.js";
import type { Repos } from "../Repos.js";

const getDbMock = mock.fn((): unknown => undefined);
mock.module("../../../../shared/infrastructure/KyselyPool.js", { exports: { KyselyPool: { getDb: getDbMock } } });
// The undefined entries here and below are stubs for names the loaded files import (Jest left them undefined).
mock.module("@churchapps/apihelper", {
  exports: {
    CurrencyHelper: undefined,
    UniqueIdHelper: { shortId: () => Math.random().toString(36).slice(2, 13) },
    DateHelper: { addDays: (date: Date, days: number) => new Date(date.getTime() + days * 86400000), toMysqlDate: (d: Date) => new Date(d).toISOString().slice(0, 19).replace("T", " ") }
  }
});
const send = mock.fn(async (..._args: unknown[]) => "sent");
mock.module("../../../../shared/infrastructure/index.js", { exports: { RepoManager: { getRepos: mock.fn() } } });
mock.module("../../../../shared/modules/index.js", {
  exports: {
    getAttendanceModuleGateway: undefined,
    getGivingModuleGateway: undefined,
    getMembershipModuleGateway: () => ({ loadPerson: async (_c: string, id: string) => ({ id, displayName: "Sample Volunteer", email: "volunteer@example.test" }), loadChurch: async () => ({ name: "Sample Church", timeZone: "UTC" }), loadGroupLeaderPersonIds: async () => [] }),
    getMessagingModuleGateway: () => ({ sendServingWorkflowMessage: (...args: unknown[]) => send(...args) })
  }
});
mock.module("../../../../shared/helpers/NotificationService.js", { exports: { NotificationService: { createNotifications: async () => [] } } });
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
const { up: initial } = await import("../../../../../tools/migrations/doing/2026-04-03_initial_schema.js");
const { up: workflows } = await import("../../../../../tools/migrations/doing/2026-06-05_workflows.js");
const { up: triggers } = await import("../../../../../tools/migrations/doing/2026-06-06_workflowTriggers.js");
const { up: unify } = await import("../../../../../tools/migrations/doing/2026-06-07_unify_form_triggers.js");
const { up: actions } = await import("../../../../../tools/migrations/doing/2026-06-08_workflow_automations.js");
const { up: scheduling } = await import("../../../../../tools/migrations/doing/2026-06-11_auto_scheduling.js");
const { up, down } = await import("../../../../../tools/migrations/doing/2026-10-22_assignment_confirmation_workflows.js");
const { up: instructions } = await import("../../../../../tools/migrations/doing/2026-11-23_workflowSteps_instructions.js");
const { up: declineReason } = await import("../../../../../tools/migrations/doing/2026-11-24_assignment_decline_reason.js");

// The parts of mysql2's typeCast field this test reads (mysql2 does not export the type from its root).
interface TypeCastField { type: string; length: number; buffer: () => Buffer | null }

// node:test's describe.skip reports no tests, so the suite always runs and, without the opt-in, each test is skipped
// (same names as Jest's describe.skip) and the hooks do nothing.
const databaseTests = process.env.CONFIRMATION_TEST_MYSQL === "1";
const dbIt = databaseTests ? it : it.skip;
describe("assignment confirmation migrations and repositories (MySQL 8)", () => {
  let db: Kysely<DoingDatabase>;
  let server: Kysely<Record<string, never>>;
  const tasks = new TaskRepo();
  const assignments = new AssignmentRepo();
  const database = "churchapps_confirmation_test";
  before(async () => {
    if (!databaseTests) return;
    const config = { host: "127.0.0.1", port: Number(process.env.CONFIRMATION_TEST_PORT || 33307), user: "root", password: "", connectionLimit: 2, typeCast(field: TypeCastField, next: () => unknown) { if (field.type === "BIT" && field.length === 1) { const bytes = field.buffer(); return bytes ? bytes[0] === 1 : null; } return next(); } };
    server = new Kysely({ dialect: new MysqlDialect({ pool: createPool(config) }) });
    // The hard-coded disposable name and localhost prevent pointing this test at church data.
    await sql`drop database if exists ${sql.id(database)}`.execute(server);
    await sql`create database ${sql.id(database)}`.execute(server);
    db = new Kysely({ dialect: new MysqlDialect({ pool: createPool({ ...config, database }) }) });
    getDbMock.mock.mockImplementation(() => db);
    for (const migration of [
      initial, workflows, triggers, unify, actions, scheduling, up, instructions, declineReason
    ]) await migration(db);
    await sql`insert into plans (id, churchId, name, serviceDate, prepared) values ('plan1', 'c1', 'Sample service', '2030-04-07', 0)`.execute(db);
    await sql`insert into positions (id, churchId, planId, name) values ('pos1', 'c1', 'plan1', 'Greeter')`.execute(db);
  }, { timeout: 180000 });
  after(async () => {
    if (!databaseTests) return;
    if (db) await db.destroy();
    if (server) { await sql`drop database if exists ${sql.id(database)}`.execute(server); await server.destroy(); }
  });
  beforeEach(async () => { if (!databaseTests) return; await db.deleteFrom("tasks").execute(); await db.deleteFrom("assignments").execute(); });

  dbIt("scopes issuance by church and never enrolls through ordinary saves", async () => {
    const a = await assignments.save({ churchId: "c1", personId: "p1", positionId: "pos1", status: "Unconfirmed", confirmationWorkflowId: "forged" });
    assert.equal((await assignments.load("c1", a.id)).confirmationWorkflowId, null);
    await assignments.issueConfirmation("c2", a.id, "wf1");
    assert.equal((await assignments.load("c1", a.id)).confirmationWorkflowId, null);
    await Promise.all([assignments.issueConfirmation("c1", a.id, "wf1"), assignments.issueConfirmation("c1", a.id, "wf2")]);
    assert.ok(["wf1", "wf2"].includes((await assignments.load("c1", a.id)).confirmationWorkflowId));
    assert.equal((await assignments.loadIssuedConfirmations()).length, 1);
  });

  dbIt("serializes request execution across connections and releases the lock after failure", async () => {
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

  dbIt("reuses the locked connection for repo calls with a two-connection Lambda pool", async () => {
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

  dbIt("enforces one case key and prevents stale saves from reopening a closed card", async () => {
    const task = await tasks.save({ churchId: "c1", taskType: "card", assignmentId: "a1", followupKey: "a1", status: "Open", data: "{}" });
    await assert.rejects(tasks.save({ churchId: "c1", assignmentId: "a1", followupKey: "a1", status: "Open" }));
    await tasks.save({ ...task, status: "Closed", dateClosed: new Date() });
    await tasks.save({ ...task, status: "Open" });
    assert.equal((await tasks.load("c1", task.id)).status, "Closed");
    assert.equal(await tasks.loadByFollowupKey("c2", "a1"), null);
  });

  dbIt("hands only accepted workflow requests to service reminders and preserves legacy unconfirmed reminders", async () => {
    for (const [id, status, workflow] of [["a1", "Unconfirmed", "wf1"], ["a2", "Accepted", "wf1"], ["a3", "Declined", "wf1"], ["a4", "Unconfirmed", null]]) {
      await db.insertInto("assignments").values({ id, churchId: "c1", personId: id, positionId: "pos1", status, confirmationWorkflowId: workflow }).execute();
    }
    assert.deepEqual((await assignments.loadForReminder("c1", "plan1")).map((a) => a.id).sort(), ["a2", "a4"]);
    assert.deepEqual(await assignments.loadForReminder("c2", "plan1"), []);
    await db.updateTable("plans").set({ prepared: true }).where("id", "=", "plan1").execute();
    assert.deepEqual(await assignments.loadForReminder("c1", "plan1"), []);
    await db.updateTable("plans").set({ prepared: false }).where("id", "=", "plan1").execute();
  });

  dbIt("runs the editable default sequence through real repositories, waits, routing and response closure", async () => {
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

  dbIt("reverses the additive migration without deleting assignments or tasks", async () => {
    const a = await assignments.save({ churchId: "c1", personId: "p1", positionId: "pos1", status: "Accepted" });
    await down(db);
    const columns = await sql<{ Field: string }>`show columns from tasks like 'assignmentId'`.execute(db);
    assert.equal((columns.rows).length, 0);
    assert.equal((await db.selectFrom("assignments").select("id").execute())[0].id, a.id);
    await up(db);
  });
});
