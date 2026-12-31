import "reflect-metadata";
import assert from "node:assert/strict";
import { afterEach, beforeEach, it, mock } from "node:test";
import type { Assignment, Plan, Position, Task, Time, Workflow, WorkflowStep, WorkflowStepAction } from "../../models/index.js";
import type { Repos } from "../../repositories/Repos.js";
import type { CardData, HistoryEntry } from "../CardData.js";
import { assertCalledWith, assertObjectContains, objectContains } from "../../../../__tests__/assertHelpers.js";

// The real package is not loaded; names other loaded files import are undefined, as under jest.
mock.module("@churchapps/apihelper", { exports: { DateHelper: { addDays: (d: Date, n: number) => new Date(d.getTime() + n * 86400000) }, CurrencyHelper: undefined } });
const getRepos = mock.fn();
mock.module("../../../../shared/infrastructure/index.js", { exports: { RepoManager: { getRepos } } });
mock.module("../../repositories/index.js", { exports: { Repos: class {} } });
mock.module("../../../../shared/helpers/Environment.js", { exports: { Environment: { jwtSecret: "synthetic-test-secret", doingApi: "http://localhost/doing" } } });
// Recreated in beforeEach (jest.clearAllMocks + mockResolvedValue("sent")); the module mocks call through these bindings.
let delivery = mock.fn(async (..._args: unknown[]): Promise<string> => "sent");
let notify = mock.fn(async (..._args: unknown[]): Promise<unknown[]> => []);
let parents: object[] = [];
mock.module("../../../../shared/helpers/NotificationService.js", { exports: { NotificationService: { createNotifications: (...args: unknown[]) => notify(...args) } } });
mock.module("../../../../shared/modules/index.js", {
  exports: {
    getMembershipModuleGateway: () => ({ loadGroupLeaderPersonIds: async (): Promise<string[]> => [], loadPerson: async (_c: string, id: string) => ({ id, displayName: "Sample Volunteer", email: "volunteer@example.test", mobilePhone: "+15555550123" }), loadParents: async () => parents, loadChurch: async () => ({ name: "Sample Church", timeZone: "UTC", subDomain: "example" }) }),
    getMessagingModuleGateway: () => ({ sendServingWorkflowMessage: (...args: unknown[]) => delivery(...args) }),
    // Imported by other loaded files; undefined as under jest's factory mock.
    getAttendanceModuleGateway: undefined,
    getContentModuleGateway: undefined,
    getDoingModuleGateway: undefined,
    getGivingModuleGateway: undefined
  }
});
const personMatchesStepRoute = mock.fn(async (..._args: unknown[]) => false);
mock.module("../ConjunctionHelper.js", { exports: { ConjunctionHelper: { personMatchesStepRoute } } });
const validate = mock.fn(async (): Promise<null> => null);
mock.module("../../../../shared/webhooks/UrlValidator.js", { exports: { UrlValidator: { validate } } });

const { AssignmentWorkflowHelper: Followup } = await import("../AssignmentWorkflowHelper.js");
const { WorkflowHelper } = await import("../WorkflowHelper.js");
const { WorkflowTemplates } = await import("../WorkflowTemplates.js");
const { statusFromError } = await import("../../../../shared/helpers/httpError.js");

// expect(history).toEqual(expect.arrayContaining([expect.objectContaining({ message })])).
const historyOf = (task: Task) => JSON.parse(task.data).history as HistoryEntry[];

// In-memory fakes return partial rows, so each repo method may resolve to a partial of what the real one returns.
type Loose<R> = R extends (infer E)[] ? Partial<E>[] : R extends object ? Partial<R> : R;
type FakeRepo<T> = { [K in keyof T]?: T[K] extends (...args: infer A) => Promise<infer R> ? (...args: A) => Promise<Loose<R>> : T[K] };
type FakeRepos = { [K in keyof Repos]?: FakeRepo<Repos[K]> };

const clone = <T>(value: T): T => value == null ? value : structuredClone(value);
function fixture() {
  let id = 0;
  const plans: Plan[] = [{ id: "plan1", churchId: "c1", ministryId: "ministry1", name: "Sample Service", serviceDate: new Date(2030, 3, 7), confirmationWorkflowId: "wf1" }];
  const positions: Position[] = [{ id: "pos1", churchId: "c1", planId: "plan1", name: "Greeter" }];
  const assignments: Assignment[] = [{ id: "a1", churchId: "c1", positionId: "pos1", personId: "p1", status: "Unconfirmed" }];
  const workflows: Workflow[] = [{ id: "wf1", churchId: "c1", active: true, workflowType: "assignmentConfirmation" }];
  const steps: WorkflowStep[] = [{ id: "s1", churchId: "c1", workflowId: "wf1", name: "Wait" }, { id: "s2", churchId: "c1", workflowId: "wf1", name: "Call", expectedResponseDays: 1, defaultAssignToType: "person", defaultAssignToId: "leader1", defaultAssignToLabel: "Sample Leader" }];
  const actions: WorkflowStepAction[] = WorkflowTemplates.get("assignmentConfirmation").steps[0].actions.map((a, i) => ({ ...a, config: JSON.stringify(a.config || {}), id: `action${i}`, stepId: "s1" }));
  const tasks: Task[] = [];
  const locks = new Set<string>();
  const load = <T extends { churchId?: string; id?: string }>(list: T[]) => mock.fn(async (c: string, key: string) => clone(list.find((x) => x.churchId === c && x.id === key) || null));
  // Kept by name so a test can wrap it (jest's getMockImplementation()).
  const saveTask = async (task: Task) => { task.id ||= `task${++id}`; const i = tasks.findIndex((t) => t.id === task.id && t.churchId === task.churchId); if (i === -1) tasks.push(clone(task)); else tasks[i] = clone(task); return task; };
  const mocks = {
    time: { loadByPlanId: mock.fn(async (): Promise<Time[]> => []) },
    plan: { load: load(plans) },
    position: { load: load(positions) },
    workflow: { load: load(workflows) },
    assignment: {
      load: load(assignments),
      loadByPlanId: mock.fn(async (c: string, plan: string) => clone(assignments.filter((a) => a.churchId === c && positions.some((p) => p.id === a.positionId && p.planId === plan)))),
      issueConfirmation: mock.fn(async (c: string, key: string, workflowId: string) => { const a = assignments.find((x) => x.churchId === c && x.id === key); if (a?.status !== "Unconfirmed" || a.notified || a.confirmationWorkflowId) return false; Object.assign(a, { confirmationWorkflowId: workflowId, notified: new Date() }); return true; }),
      loadIssuedConfirmations: mock.fn(async () => clone(assignments.filter((a) => a.confirmationWorkflowId && a.status === "Unconfirmed" && !tasks.some((t) => t.followupKey === a.id && t.churchId === a.churchId))))
    },
    workflowStep: { load: load(steps), loadForWorkflow: mock.fn(async (c: string, w: string) => clone(steps.filter((s) => s.churchId === c && s.workflowId === w))) },
    workflowStepAction: { loadForStep: mock.fn(async (_c: string, stepId: string) => clone(actions.filter((a) => a.stepId === stepId))) },
    workflowStepRoute: { loadForStep: mock.fn(async (_c: string, stepId: string) => stepId === "s1" ? [{ id: "route1", trigger: "onEnter", kind: "always", targetStepId: "s2" }] : []) },
    task: {
      load: load(tasks),
      loadMaxSortForStep: mock.fn(async () => 1),
      save: mock.fn(saveTask),
      loadByFollowupKey: mock.fn(async (c: string, key: string) => clone(tasks.find((t) => t.churchId === c && t.followupKey === key) || null)),
      loadForAssignment: mock.fn(async (c: string, key: string) => clone(tasks.filter((t) => t.churchId === c && t.assignmentId === key && t.status === "Open"))),
      loadOpenAssignmentCards: mock.fn(async () => clone(tasks.filter((t) => t.assignmentId && t.workflowId && t.status === "Open"))),
      loadSnoozedDueAllChurches: mock.fn(async () => clone(tasks.filter((t) => t.status === "Open" && t.snoozedUntil && new Date(t.snoozedUntil) <= new Date()))),
      withAssignmentLock: mock.fn(async (c: string, key: string, fn: () => Promise<unknown>) => { const lock = `${c}/${key}`; if (locks.has(lock)) return null; locks.add(lock); try { return await fn(); } finally { locks.delete(lock); } })
    }
  };
  const fake: FakeRepos = mocks;
  return { repos: fake as Repos & typeof mocks, saveTask, plans, positions, assignments, workflows, steps, actions, tasks };
}

beforeEach(() => {
  getRepos.mock.resetCalls(); personMatchesStepRoute.mock.resetCalls(); validate.mock.resetCalls();
  delivery = mock.fn(async (..._args: unknown[]): Promise<string> => "sent");
  notify = mock.fn(async (..._args: unknown[]): Promise<unknown[]> => []);
  mock.timers.enable({ apis: ["Date"], now: new Date("2030-04-01T12:00:00Z") });
});
afterEach(() => mock.timers.reset());

it("suppresses draft requests and rejects a workflow from another church", async () => {
  const f = fixture(); f.plans[0].prepared = true;
  await assert.rejects(Followup.issuePlan("c1", "plan1", f.repos), /Publish/);
  f.plans[0].prepared = false; f.workflows[0].churchId = "c2";
  await assert.rejects(Followup.issuePlan("c1", "plan1", f.repos), /this church/);
  assert.equal(delivery.mock.callCount(), 0); assert.equal(notify.mock.callCount(), 0);
});

// Production: 3 "The response deadline has passed" 500s on POST /doing/plans/:id/issueRequests in one evening.
// Issuing requests for a plan that cannot take them is a bad request, not a server failure.
it("answers 400 when a plan cannot issue requests", async () => {
  const f = fixture(); f.plans[0].serviceDate = new Date(2030, 2, 1);
  const expired = await Followup.issuePlan("c1", "plan1", f.repos).catch((e) => e);
  assert.equal(expired.message, "The response deadline has passed");
  assert.equal(statusFromError(expired), 400);
  f.plans[0].prepared = true;
  assert.equal(statusFromError(await Followup.issuePlan("c1", "plan1", f.repos).catch((e) => e)), 400);
  f.plans[0].prepared = false; f.plans[0].confirmationWorkflowId = null;
  assert.equal(statusFromError(await Followup.issuePlan("c1", "plan1", f.repos).catch((e) => e)), 400);
  f.plans[0].confirmationWorkflowId = "wf1"; f.workflows[0].active = false;
  assert.equal(statusFromError(await Followup.issuePlan("c1", "plan1", f.repos).catch((e) => e)), 400);
  assert.equal(delivery.mock.callCount(), 0);
});

it("does not backfill old notified/imported assignments or self-signups", async () => {
  const f = fixture(); f.assignments[0].notified = new Date();
  f.assignments.push({ ...f.assignments[0], id: "accepted", status: "Accepted", notified: undefined });
  await Followup.issuePlan("c1", "plan1", f.repos);
  assert.equal(f.tasks.length, 0); assert.equal(delivery.mock.callCount(), 0);
});

it("issues one durable card and app alert per request, even with concurrent issuance and retries", async () => {
  const f = fixture();
  await Promise.all([Followup.issuePlan("c1", "plan1", f.repos), Followup.issuePlan("c1", "plan1", f.repos)]);
  await Followup.issuePlan("c1", "plan1", f.repos); await Followup.processPending(f.repos);
  assert.equal(f.tasks.length, 1); assert.equal(delivery.mock.callCount(), 2); assert.equal(notify.mock.callCount(), 1);
  assert.deepEqual(notify.mock.calls[0].arguments[7], { appOnly: true, category: "serving_schedule", includeParents: true });
  assert.deepEqual(f.tasks[0].snoozedUntil, new Date("2030-04-03T12:00:00Z"));
  assertObjectContains(JSON.parse(f.tasks[0].data).assignment, { planId: "plan1", positionId: "pos1", personId: "p1" });
});

for (const status of ["Accepted", "Declined"]) {
  it(`closes on ${status} during a wait and never sends the next message`, async () => {
    const f = fixture(); await Followup.issuePlan("c1", "plan1", f.repos);
    f.assignments[0].status = status;
    mock.timers.setTime(new Date("2030-04-04T12:00:00Z").getTime());
    await WorkflowHelper.processSnoozed(f.repos);
    assert.equal(delivery.mock.callCount(), 2); assert.equal(f.tasks[0].status, "Closed"); assert.equal(f.tasks[0].snoozedUntil, null);
    assert.equal(JSON.parse(f.tasks[0].data).assignmentOutcome, status);
  });
}

it("rechecks live response between two actions in the same wake", async () => {
  const f = fixture(); delivery.mock.mockImplementationOnce(async () => { f.assignments[0].status = "Accepted"; return "sent"; });
  await Followup.issuePlan("c1", "plan1", f.repos);
  assert.equal(delivery.mock.callCount(), 1); assert.equal(f.tasks[0].status, "Closed");
});

it("keeps two requests for one person independent, including a replacement request", async () => {
  const f = fixture(); f.positions.push({ ...f.positions[0], id: "pos2", name: "Host" });
  f.assignments.push({ ...f.assignments[0], id: "a2", positionId: "pos2" });
  await Followup.issuePlan("c1", "plan1", f.repos);
  f.assignments[0].status = "Declined"; await Followup.reconcileAssignment("c1", "a1", f.repos);
  f.assignments.push({ id: "replacement", churchId: "c1", positionId: "pos1", personId: "p2", status: "Unconfirmed" });
  await Followup.issuePlan("c1", "plan1", f.repos);
  assert.deepEqual(f.tasks.map((t) => [t.assignmentId, t.status]), [["a1", "Closed"], ["a2", "Open"], ["replacement", "Open"]]);
});

it("resumes waits and routes into an assigned human call card with a due date and history", async () => {
  const f = fixture(); await Followup.issuePlan("c1", "plan1", f.repos);
  mock.timers.setTime(new Date("2030-04-03T12:01:00Z").getTime()); await WorkflowHelper.processSnoozed(f.repos);
  assert.equal(delivery.mock.callCount(), 3);
  mock.timers.setTime(new Date("2030-04-04T12:02:00Z").getTime()); await WorkflowHelper.processSnoozed(f.repos);
  assertObjectContains(f.tasks[0], { stepId: "s2", status: "Open", assignedToId: "leader1" });
  assert.equal(new Date(f.tasks[0].dueDate).toISOString(), "2030-04-05T12:02:00.000Z");
  assert.ok(historyOf(f.tasks[0]).some((h) => objectContains(h, { message: "Waiting 2 day(s)" })));
});

for (const kind of ["draft", "removed", "changed", "rescheduled", "disabled"]) {
  it(`stops obsolete requests (${kind})`, async () => {
    const f = fixture(); await Followup.issuePlan("c1", "plan1", f.repos);
    if (kind === "draft") f.plans[0].prepared = true;
    if (kind === "removed") f.assignments.splice(0);
    if (kind === "changed") f.assignments[0].personId = "p2";
    if (kind === "rescheduled") f.plans[0].serviceDate = new Date(2030, 3, 14);
    if (kind === "disabled") f.workflows[0].active = false;
    await Followup.processPending(f.repos);
    assert.equal(f.tasks[0].status, "Closed"); assert.equal(delivery.mock.callCount(), 2);
  });
}

it("leaves a due human exception when an unanswered request expires, without marking the role accepted", async () => {
  const f = fixture(); await Followup.issuePlan("c1", "plan1", f.repos);
  mock.timers.setTime(new Date("2030-04-08T01:00:00Z").getTime()); await Followup.processPending(f.repos); await Followup.processPending(f.repos);
  assert.equal(delivery.mock.callCount(), 2); assert.equal(f.assignments[0].status, "Unconfirmed");
  assert.equal(f.tasks[0].status, "Closed");
  assertObjectContains(f.tasks[1], { taskType: "FollowUp", status: "Open", assignedToType: "group", assignedToId: "ministry1" });
  assert.equal(f.tasks.length, 2);
});

it("records skipped/blocked delivery and retains the follow-up case", async () => {
  const f = fixture(); delivery.mock.mockImplementation(async () => "blocked (no_provider)");
  await Followup.issuePlan("c1", "plan1", f.repos);
  assert.equal(f.tasks[0].status, "Open");
  assert.ok(historyOf(f.tasks[0]).some((h) => objectContains(h, { message: "Text: blocked (no_provider)" })));
});

it("names the volunteer in the serving request email subject and greeting", async () => {
  const f = fixture();
  await Followup.issuePlan("c1", "plan1", f.repos);
  const email = delivery.mock.calls.map((c) => c.arguments[5] as { subject: string; html: string; text: string }).find((m) => m.subject.includes("Serving request"));
  assert.equal(email.subject, "Serving request for Sample Volunteer: Sample Service · Greeter · 2030-04-07");
  assert.match(email.html, /^<p>Hi Sample,<\/p>/);
});

it("sends a child's request to each parent, and once to an address the family shares", async () => {
  parents = [{ childName: "Emma", personId: "mom", displayName: "Mom", email: "volunteer@example.test", mobilePhone: "+15555550199" }, { childName: "Emma", personId: "dad", displayName: "Dad", email: "dad@example.test", mobilePhone: "+15555550123" }];
  try {
    const f = fixture();
    await Followup.issuePlan("c1", "plan1", f.repos);
    const emails = delivery.mock.calls.filter((c) => c.arguments[3] === "email").map((c) => c.arguments[1]);
    assert.ok(emails.length > 0);
    assert.deepEqual([...new Set(emails)], ["mom", "dad"]);
  } finally { parents = []; }
});

it("repairs a failure after durable issuance but before card creation", async () => {
  const f = fixture(); f.repos.task.save.mock.mockImplementationOnce(async () => { throw new Error("transient DB failure"); });
  await assert.rejects(Followup.issuePlan("c1", "plan1", f.repos), /transient/);
  assert.equal(f.assignments[0].confirmationWorkflowId, "wf1");
  await Followup.processPending(f.repos); assert.equal(f.tasks.length, 1); assert.equal(delivery.mock.callCount(), 2);
});

it("does not replay an action after a crash with an uncertain provider result", async () => {
  const f = fixture();
  const save = f.saveTask;
  let failed = false;
  f.repos.task.save.mock.mockImplementation(async (task: Task) => {
    if (!failed && (JSON.parse(task.data || "{}") as CardData).actionAttempts?.action0 === "finished") { failed = true; throw new Error("crash after provider send"); }
    return save(task);
  });
  await assert.rejects(Followup.issuePlan("c1", "plan1", f.repos), /crash/);
  await Followup.processPending(f.repos);
  assert.equal(delivery.mock.callCount(), 2); // initial email once, then text once
  assert.ok(historyOf(f.tasks[0]).some((h) => typeof h.message === "string" && h.message.includes("outcome unknown")));
});

it("links human tasks to the request and closes them when the volunteer responds", async () => {
  const f = fixture(); f.actions.unshift({ id: "callTask", stepId: "s1", actionType: "createTask", config: JSON.stringify({ title: "Call volunteer", assignedToType: "person", assignedToId: "leader1", dueDays: 1 }) });
  await Followup.issuePlan("c1", "plan1", f.repos);
  assertObjectContains(f.tasks[1], { taskType: "FollowUp", assignmentId: "a1", assignedToId: "leader1" });
  assert.equal(new Date(f.tasks[1].dueDate).toISOString(), "2030-04-02T12:00:00.000Z");
  f.assignments[0].status = "Accepted"; await Followup.reconcileAssignment("c1", "a1", f.repos);
  assert.equal(f.tasks.every((t) => t.status === "Closed"), true);
});


it("blocks generic text/email actions on assignment-bound cards", async () => {
  const f = fixture();
  f.actions.unshift({ id: "genericText", stepId: "s1", actionType: "sendText", config: JSON.stringify({ message: "Generic shortcut" }) });
  f.actions.unshift({ id: "genericEmail", stepId: "s1", actionType: "sendEmail", config: JSON.stringify({ templateId: "template1" }) });
  await Followup.issuePlan("c1", "plan1", f.repos);
  const history = JSON.parse(f.tasks[0].data).history.map((h: HistoryEntry) => h.message);
  assert.ok(history.includes("Action sendText failed: Use a serving request message for assignment confirmation"));
  assert.ok(history.includes("Action sendEmail failed: Use a serving request message for assignment confirmation"));
  assert.equal(delivery.mock.callCount(), 2);
});

it("matches the assigned-volunteer UI's latest relevant boundary instead of the self-signup deadline", async () => {
  const f = fixture(); f.plans[0].signupDeadlineHours = 48; f.positions[0].categoryName = "Welcome";
  f.repos.time.loadByPlanId.mock.mockImplementation(async () => [
    { teams: "Welcome", startTime: new Date("2030-04-07T09:00:00Z"), endTime: new Date("2030-04-07T11:00:00Z") },
    { teams: "Welcome", startTime: new Date("2030-04-07T12:00:00Z") },
    { teams: "Music", endTime: new Date("2030-04-07T15:00:00Z") }
  ]);
  assert.equal((await Followup.followupDeadline("c1", f.plans[0], f.repos, f.positions[0])).toISOString(), "2030-04-07T12:00:00.000Z");
  await Followup.issuePlan("c1", "plan1", f.repos);
  mock.timers.setTime(new Date("2030-04-07T11:59:00Z").getTime()); await Followup.reconcileAssignment("c1", "a1", f.repos);
  assert.equal(f.tasks[0].status, "Open");
  mock.timers.setTime(new Date("2030-04-07T12:00:00Z").getTime()); await Followup.processPending(f.repos);
  assert.equal(f.tasks[0].status, "Closed"); assert.equal(f.tasks[1].status, "Open"); assert.equal(f.assignments[0].status, "Unconfirmed");
});

it("uses an explicit end-of-service-day safety expiry when no relevant times exist", async () => {
  const f = fixture(); f.plans[0].signupDeadlineHours = 48;
  assert.equal((await Followup.followupDeadline("c1", f.plans[0], f.repos, f.positions[0])).toISOString(), "2030-04-08T00:00:00.000Z");
});


it("retains person-based routing for tailoring assignment follow-up", async () => {
  const f = fixture(); f.actions.splice(0);
  personMatchesStepRoute.mock.mockImplementationOnce(async () => true);
  f.repos.workflowStepRoute.loadForStep.mock.mockImplementation(async (_c: string, step: string) => step === "s1" ? [{ id: "personRoute", trigger: "onEnter", kind: "personMatch", targetStepId: "s2" }] : []);
  await Followup.issuePlan("c1", "plan1", f.repos);
  assertCalledWith(personMatchesStepRoute, "c1", "personRoute", "p1", f.repos);
  assertObjectContains(f.tasks[0], { stepId: "s2", assignmentId: "a1", associatedWithType: "person", assignedToId: "leader1" });
});

it("wakes a human snooze without replaying outreach", async () => {
  const f = fixture(); await Followup.issuePlan("c1", "plan1", f.repos);
  mock.timers.setTime(new Date("2030-04-03T12:01:00Z").getTime()); await Followup.processPending(f.repos);
  mock.timers.setTime(new Date("2030-04-04T12:02:00Z").getTime()); await Followup.processPending(f.repos);
  await WorkflowHelper.snooze(structuredClone(f.tasks[0]), 1, f.repos);
  mock.timers.setTime(new Date("2030-04-05T12:03:00Z").getTime()); await Followup.processPending(f.repos);
  assert.equal(f.tasks[0].snoozedUntil, null); assert.equal(f.tasks[0].stepId, "s2"); assert.equal(delivery.mock.callCount(), 3);
  assert.ok(JSON.parse(f.tasks[0].data).history.map((h: HistoryEntry) => h.message).includes("Snooze ended"));
});


it("records call completion, skip and manual moves without dropping the unanswered owned case", async () => {
  const f = fixture(); await Followup.issuePlan("c1", "plan1", f.repos);
  mock.timers.setTime(new Date("2030-04-03T12:01:00Z").getTime()); await Followup.processPending(f.repos);
  mock.timers.setTime(new Date("2030-04-04T12:02:00Z").getTime()); await Followup.processPending(f.repos);
  const card = structuredClone(f.tasks[0]);
  await WorkflowHelper.moveRelative(card, 1, f.repos); // last-step skip stays tracked
  await WorkflowHelper.moveToStep(card, "s2", f.repos, true); // manual placement stays tracked
  await WorkflowHelper.complete(card, f.repos);
  assertObjectContains(f.tasks[0], { status: "Open", assignedToId: "leader1", assignmentId: "a1" });
  assert.equal(f.assignments[0].status, "Unconfirmed");
  assert.ok(JSON.parse(f.tasks[0].data).humanFollowupCompletedAt);
  assert.equal(new Date(f.tasks[0].dueDate).toISOString(), "2030-04-08T00:00:00.000Z");
  mock.timers.setTime(new Date("2030-04-08T00:00:00Z").getTime()); await Followup.processPending(f.repos);
  assert.equal(f.tasks[0].status, "Closed"); assertObjectContains(f.tasks[1], { status: "Open", assignedToId: "leader1", taskType: "FollowUp" });
  assert.equal(delivery.mock.callCount(), 3);
});

it("still closes a completed human follow-up case when the volunteer accepts", async () => {
  const f = fixture(); await Followup.issuePlan("c1", "plan1", f.repos);
  await WorkflowHelper.complete(structuredClone(f.tasks[0]), f.repos);
  f.assignments[0].status = "Accepted"; await Followup.reconcileAssignment("c1", "a1", f.repos);
  assert.equal(f.tasks[0].status, "Closed"); assert.equal(JSON.parse(f.tasks[0].data).assignmentOutcome, "Accepted");
});
