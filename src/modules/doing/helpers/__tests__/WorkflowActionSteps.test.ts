/** Tests on-enter actions + drip (delay+resume); mocks avoid external deps; repos passed explicitly. */
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import { isDeepStrictEqual } from "node:util";
import type { Repos } from "../../repositories/Repos.js";
import type { Task, Workflow, WorkflowStepAction, WorkflowStepRoute } from "../../models/index.js";
import type { HistoryEntry } from "../CardData.js";
import type { EventContext } from "../EventContext.js";
import { assertCalledWith, assertCalledWithMatching, objectContains } from "../../../../__tests__/assertHelpers.js";

const stopIfResolvedMock = mock.fn(async () => false);
const processPendingMock = mock.fn(async () => 0);
mock.module("../AssignmentWorkflowHelper.js", { exports: { AssignmentWorkflowHelper: { workflowType: "assignmentConfirmation", stopIfResolved: stopIfResolvedMock, processPending: processPendingMock } } });

mock.module("@churchapps/apihelper", {
  exports: {
    DateHelper: { addDays: (d: Date, n: number) => new Date(d.getTime() + n * 86400000) },
    UniqueIdHelper: { shortId: () => "id" + Math.random().toString(36).slice(2, 8) }
  }
});

type AsyncFn = (...args: unknown[]) => Promise<unknown>;
const sendTemplatedEmailMock = mock.fn<AsyncFn>(async () => true);
const sendPersonTextMock = mock.fn<AsyncFn>(async () => ({ ok: true }));
const addGroupMemberMock = mock.fn<AsyncFn>(async () => undefined);
const setPersonFieldMock = mock.fn<AsyncFn>(async () => undefined);
const loadPersonMock = mock.fn<AsyncFn>(async () => ({ email: "p@example.com" }));
const loadChurchMock = mock.fn<AsyncFn>(async () => ({ name: "Demo Church" }));
const recordAttendanceMock = mock.fn<AsyncFn>(async () => 1);
mock.module("../../../../shared/modules/index.js", {
  exports: {
    getMembershipModuleGateway: () => ({ loadPerson: loadPersonMock, loadChurch: loadChurchMock, addGroupMember: addGroupMemberMock, setPersonField: setPersonFieldMock }),
    getMessagingModuleGateway: () => ({ sendTemplatedEmail: sendTemplatedEmailMock, sendPersonText: sendPersonTextMock }),
    getAttendanceModuleGateway: () => ({ recordAttendance: recordAttendanceMock })
  }
});

const validateMock = mock.fn(async () => null);
mock.module("../../../../shared/webhooks/UrlValidator.js", { exports: { UrlValidator: { validate: validateMock } } });

const notifyMock = mock.fn<AsyncFn>(async () => undefined);
mock.module("../../../../shared/helpers/NotificationService.js", { exports: { NotificationService: { createNotifications: notifyMock } } });

mock.module("../../../../shared/helpers/Environment.js", { exports: { Environment: { b1AdminRoot: "https://admin.test" } } });

const donationExtrasMock = mock.fn(async (_c: string, event: EventContext | undefined, _format?: string) => (event?.donationId ? { amount: "$50.00", fund: "General Fund" } : {}));
mock.module("../DonationMergeHelper.js", { exports: { DonationMergeHelper: { extras: donationExtrasMock } } });

const personMatchesStepRouteMock = mock.fn<AsyncFn>(async () => false);
mock.module("../ConjunctionHelper.js", { exports: { ConjunctionHelper: { personMatchesStepRoute: personMatchesStepRouteMock } } });

// Avoid loading the DB/Environment chain. Repos are passed in explicitly, so RepoManager is unused.
const getReposMock = mock.fn();
mock.module("../../../../shared/infrastructure/index.js", { exports: { RepoManager: { getRepos: getReposMock } } });
mock.module("../../repositories/index.js", { exports: { Repos: class {} } });

const { WorkflowHelper } = await import("../WorkflowHelper.js");

// The recipient objects below list donorNumber: undefined because the helper always sets the key; Jest's toHaveBeenCalledWith ignored undefined properties.

// jest.clearAllMocks(): forget the calls on every module-level mock (implementations stay).
const gatewayMocks = [sendTemplatedEmailMock, sendPersonTextMock, addGroupMemberMock, setPersonFieldMock, loadPersonMock, loadChurchMock, recordAttendanceMock];
const otherMocks = [stopIfResolvedMock, processPendingMock, validateMock, notifyMock, donationExtrasMock, personMatchesStepRouteMock, getReposMock];
function clearAllMocks() {
  for (const fn of [...gatewayMocks, ...otherMocks]) fn.mock.resetCalls();
}

type FakeRepos = { [K in keyof Repos]?: { [M in keyof Repos[K]]?: Repos[K][M] extends (...args: infer A) => unknown ? (...args: A) => unknown : Repos[K][M] } };
const asRepos = (fake: FakeRepos) => fake as Repos;

interface FakeStep { id: string; workflowId: string; sort: number; name: string }

function buildRepos(steps: FakeStep[], actionsByStep: Record<string, WorkflowStepAction[]>, routesByStep: Record<string, WorkflowStepRoute[]> = {}) {
  const stepsById: Record<string, FakeStep> = {};
  steps.forEach((s) => { stepsById[s.id] = s; });
  return {
    workflow: { load: mock.fn(async (): Promise<Workflow | null> => null) },
    workflowStepAction: { loadForStep: mock.fn(async (_c: string, stepId: string) => actionsByStep[stepId] || []) },
    workflowStep: {
      load: mock.fn(async (_c: string, id: string) => stepsById[id] || null),
      loadForWorkflow: mock.fn(async () => [...steps].sort((a, b) => a.sort - b.sort))
    },
    workflowStepRoute: { loadForStep: mock.fn(async (_c: string, stepId: string) => routesByStep[stepId] || []) },
    task: {
      loadMaxSortForStep: mock.fn(async () => 1),
      save: mock.fn(async (t: Task) => t),
      loadSnoozedDueAllChurches: mock.fn(async (): Promise<Task[]> => [])
    }
  };
}

describe("WorkflowHelper on-enter actions", () => {
  beforeEach(() => { clearAllMocks(); });

  const steps: FakeStep[] = [
    { id: "stepA", workflowId: "wf1", sort: 1, name: "A" },
    { id: "stepACT", workflowId: "wf1", sort: 2, name: "Auto" },
    { id: "stepB", workflowId: "wf1", sort: 3, name: "B" }
  ];

  it("runs a step's on-enter action and rests the card on that step", async () => {
    const repos = buildRepos(steps, { stepACT: [{ actionType: "addNote", config: JSON.stringify({ note: "hello" }) }] });
    const task: Task = { churchId: "c1", workflowId: "wf1", stepId: "stepA", associatedWithType: "person", associatedWithId: "p1" };

    await WorkflowHelper.moveToStep(task, "stepACT", asRepos(repos));

    assert.equal(task.stepId, "stepACT"); // rests for a human; no auto-advance
    const data = JSON.parse(task.data);
    assert.ok(data.history.map((h: HistoryEntry) => h.message).includes("Note: hello"));
  });

  it("runs on-enter actions and advances when an onEnter 'always' route is present", async () => {
    const repos = buildRepos(
      steps,
      { stepACT: [{ actionType: "addNote", config: JSON.stringify({ note: "passing through" }) }] },
      { stepACT: [{ id: "r1", trigger: "onEnter", kind: "always", targetStepId: "stepB" }] }
    );
    const task: Task = { churchId: "c1", workflowId: "wf1", stepId: "stepA", associatedWithType: "person", associatedWithId: "p1" };

    await WorkflowHelper.moveToStep(task, "stepACT", asRepos(repos));

    assert.equal(task.stepId, "stepB"); // the always route advanced it after the action ran
    assert.ok(JSON.parse(task.data).history.map((h: HistoryEntry) => h.message).includes("Note: passing through"));
  });

  it("notifies the step's default assignee once when a card lands on them", async () => {
    const withDefault = steps.map((s) => (s.id === "stepACT" ? { ...s, defaultAssignToType: "person", defaultAssignToId: "p9", defaultAssignToLabel: "Donald Clark" } : s));
    const repos = buildRepos(withDefault, {});
    const task: Task = { id: "t1", churchId: "c1", workflowId: "wf1", stepId: "stepA", title: "Pat", associatedWithType: "person", associatedWithId: "p1" };

    await WorkflowHelper.moveToStep(task, "stepACT", asRepos(repos));

    assert.equal(task.assignedToId, "p9");
    assert.equal(notifyMock.mock.callCount(), 1);
    const args = notifyMock.mock.calls[0].arguments;
    assert.deepEqual(args.slice(0, 5), [["p9"], "c1", "task", "t1", "You have been assigned a card: Pat"]);
    // The new assignee is emailed at once, with the card details and a link to it.
    assert.equal((args[7] as { emailImmediate?: boolean })?.emailImmediate, true);
  });

  it("does not re-notify when the card already has an assignee", async () => {
    const withDefault = steps.map((s) => (s.id === "stepACT" ? { ...s, defaultAssignToType: "person", defaultAssignToId: "p9" } : s));
    const repos = buildRepos(withDefault, {});
    const task: Task = { id: "t1", churchId: "c1", workflowId: "wf1", stepId: "stepA", assignedToType: "person", assignedToId: "p5" };

    await WorkflowHelper.moveToStep(task, "stepACT", asRepos(repos));

    assert.equal(task.assignedToId, "p5");
    assert.equal(notifyMock.mock.callCount(), 0);
  });

  it("treats a route whose condition check throws as not matched and keeps routing", async () => {
    personMatchesStepRouteMock.mock.mockImplementationOnce(async () => { throw new Error("Invalid condition operator: contains"); });
    const repos = buildRepos(steps, {}, {
      stepACT: [
        { id: "r1", trigger: "onEnter", kind: "personMatch", targetStepId: "stepA" },
        { id: "r2", trigger: "onEnter", kind: "always", targetStepId: "stepB" }
      ]
    });
    const task: Task = { churchId: "c1", workflowId: "wf1", stepId: "stepA", associatedWithType: "person", associatedWithId: "p1" };

    await WorkflowHelper.moveToStep(task, "stepACT", asRepos(repos));

    assert.equal(task.stepId, "stepB");
    assert.ok(repos.task.save.mock.callCount() > 0);
  });

  it("does NOT run on-enter actions on a manual (suppressed) move", async () => {
    const repos = buildRepos(steps, { stepACT: [{ actionType: "addNote", config: JSON.stringify({ note: "should not run" }) }] });
    const task: Task = { churchId: "c1", workflowId: "wf1", stepId: "stepA", associatedWithType: "person", associatedWithId: "p1" };

    await WorkflowHelper.moveToStep(task, "stepACT", asRepos(repos), true); // manual move

    assert.equal(task.stepId, "stepACT");
    assert.equal(task.data, undefined); // no action ran, no history written
  });

  it("parks the card on a delay action and saves a resume cursor", async () => {
    const repos = buildRepos(steps, { stepACT: [{ actionType: "delay", config: JSON.stringify({ days: 3 }) }] });
    const task: Task = { churchId: "c1", workflowId: "wf1", stepId: "stepA", associatedWithType: "person", associatedWithId: "p1" };

    await WorkflowHelper.moveToStep(task, "stepACT", asRepos(repos));

    assert.equal(task.stepId, "stepACT"); // rests on the step while parked
    assert.ok(task.snoozedUntil instanceof Date);
    assert.ok(task.snoozedUntil.getTime() > Date.now());
    assert.deepEqual(JSON.parse(task.data).actionCursor, { stepId: "stepACT", index: 1 });
  });

  it("send email then wait then send email: sends, parks, resumes and sends again", async () => {
    const repos = buildRepos(steps, {
      stepACT: [
        { actionType: "sendEmail", sort: 1, config: JSON.stringify({ templateId: "t1" }) },
        { actionType: "delay", sort: 2, config: JSON.stringify({ days: 3 }) },
        { actionType: "sendEmail", sort: 3, config: JSON.stringify({ templateId: "t2" }) }
      ]
    });
    const task: Task = { churchId: "c1", workflowId: "wf1", stepId: "stepA", associatedWithType: "person", associatedWithId: "p1", associatedWithLabel: "Pat" };

    await WorkflowHelper.moveToStep(task, "stepACT", asRepos(repos));
    assert.equal(sendTemplatedEmailMock.mock.callCount(), 1); // first email sent on entry
    assert.deepEqual(JSON.parse(task.data).actionCursor, { stepId: "stepACT", index: 2 });

    repos.task.loadSnoozedDueAllChurches = mock.fn(async () => [task]);
    const count = await WorkflowHelper.processSnoozed(asRepos(repos));

    assert.equal(count, 1);
    assert.equal(sendTemplatedEmailMock.mock.callCount(), 2); // reminder sent after the wait
    assert.equal(task.stepId, "stepACT"); // no route → rests for a human
    assert.equal(JSON.parse(task.data).actionCursor, undefined); // sequence finished
    assert.equal(notifyMock.mock.callCount(), 0); // automation wake never pings an assignee
  });

  it("notifies the assignee when an ordinary human snooze ends (no cursor)", async () => {
    const repos = buildRepos(steps, {});
    const card: Task = { churchId: "c1", workflowId: "wf1", stepId: "stepA", snoozedUntil: new Date(Date.now() - 1000), assignedToType: "person", assignedToId: "p1", title: "Follow up" };
    repos.task.loadSnoozedDueAllChurches = mock.fn(async () => [card]);

    const count = await WorkflowHelper.processSnoozed(asRepos(repos));

    assert.equal(count, 1);
    assert.ok(notifyMock.mock.callCount() > 0);
  });

  it("clears the snooze with null so the saved card is not picked up again", async () => {
    const repos = buildRepos(steps, {});
    const card: Task = { churchId: "c1", workflowId: "wf1", stepId: "stepA", snoozedUntil: new Date(Date.now() - 1000), title: "Follow up" };
    repos.task.loadSnoozedDueAllChurches = mock.fn(async () => [card]);

    await WorkflowHelper.processSnoozed(asRepos(repos));

    assertCalledWithMatching(repos.task.save, { snoozedUntil: null });
  });

  it("runs a non-delay action (addToGroup) then rests", async () => {
    const repos = buildRepos(steps, { stepACT: [{ actionType: "addToGroup", config: JSON.stringify({ groupId: "g1", groupLabel: "Greeters" }) }] });
    const task: Task = { churchId: "c1", workflowId: "wf1", stepId: "stepA", associatedWithType: "person", associatedWithId: "p1" };

    await WorkflowHelper.moveToStep(task, "stepACT", asRepos(repos));

    assertCalledWith(addGroupMemberMock, "c1", "g1", "p1");
    assert.equal(task.stepId, "stepACT");
  });

  it("sets a built-in person field", async () => {
    const repos = buildRepos(steps, { stepACT: [{ actionType: "setField", config: JSON.stringify({ field: "membershipStatus", value: "Member" }) }] });
    const task: Task = { churchId: "c1", workflowId: "wf1", stepId: "stepA", associatedWithType: "person", associatedWithId: "p1" };

    await WorkflowHelper.moveToStep(task, "stepACT", asRepos(repos));

    assertCalledWith(setPersonFieldMock, "c1", "p1", "membershipStatus", "Member");
    assert.ok(JSON.parse(task.data).history.map((h: HistoryEntry) => h.message).includes("Set membershipStatus"));
  });

  it("sets a custom person field and names it on the card", async () => {
    const repos = buildRepos(steps, { stepACT: [{ actionType: "setField", config: JSON.stringify({ field: "personField_f1", fieldLabel: "Baptized", value: "True" }) }] });
    const task: Task = { churchId: "c1", workflowId: "wf1", stepId: "stepA", associatedWithType: "person", associatedWithId: "p1" };

    await WorkflowHelper.moveToStep(task, "stepACT", asRepos(repos));

    assertCalledWith(setPersonFieldMock, "c1", "p1", "personField_f1", "True");
    assert.ok(JSON.parse(task.data).history.map((h: HistoryEntry) => h.message).includes("Set Baptized"));
  });

  it("records a field the gateway rejects on the card and keeps the card moving", async () => {
    setPersonFieldMock.mock.mockImplementationOnce(async () => { throw new Error("Invalid person field: personField_gone"); });
    const repos = buildRepos(steps, { stepACT: [{ actionType: "setField", config: JSON.stringify({ field: "personField_gone", fieldLabel: "Old field", value: "x" }) }] });
    const task: Task = { churchId: "c1", workflowId: "wf1", stepId: "stepA", associatedWithType: "person", associatedWithId: "p1" };

    await WorkflowHelper.moveToStep(task, "stepACT", asRepos(repos));

    const messages = JSON.parse(task.data).history.map((h: HistoryEntry) => h.message);
    assert.ok(messages.includes("Action setField failed: Invalid person field: personField_gone"));
    assert.ok(!messages.includes("Set Old field"));
    assert.equal(task.stepId, "stepACT");
  });
});

describe("WorkflowHelper notifyPerson action", () => {
  beforeEach(() => { clearAllMocks(); });

  const steps: FakeStep[] = [
    { id: "stepA", workflowId: "wf1", sort: 1, name: "New" },
    { id: "stepN", workflowId: "wf1", sort: 2, name: "Pastor call" }
  ];

  it("emails and notifies the chosen person with the card's person, workflow, step and message", async () => {
    const repos = buildRepos(steps, { stepN: [{ actionType: "notifyPerson", config: JSON.stringify({ personId: "p9", personLabel: "Pastor", message: "Please call" }) }] });
    repos.workflow.load = mock.fn(async () => ({ id: "wf1", name: "Lapsed Givers" }));
    const task: Task = { id: "t1", churchId: "c1", workflowId: "wf1", stepId: "stepA", title: "Check in", associatedWithType: "person", associatedWithId: "p1", associatedWithLabel: "Donald Clark" };

    await WorkflowHelper.moveToStep(task, "stepN", asRepos(repos));

    assert.equal(notifyMock.mock.callCount(), 1);
    assert.ok(notifyMock.mock.calls.some(({ arguments: a }) => a.length === 8 && isDeepStrictEqual(a.slice(0, 7), [
      ["p9"],
      "c1",
      "task",
      "t1",
      "Donald Clark — Lapsed Givers: Pastor call. Please call",
      "https://admin.test/serving/tasks/t1",
      undefined
    ]) && objectContains(a[7], { emailImmediate: true })));
    assert.ok(JSON.parse(task.data).history.map((h: HistoryEntry) => h.message).includes("Notified Pastor"));
  });

  it("counts the email against the church email allowance, since it carries the church's message", async () => {
    const repos = buildRepos(steps, { stepN: [{ actionType: "notifyPerson", config: JSON.stringify({ personId: "p9", message: "Please call" }) }] });
    const task: Task = { id: "t1", churchId: "c1", workflowId: "wf1", stepId: "stepA", associatedWithType: "person", associatedWithId: "p1", associatedWithLabel: "Donald Clark" };

    await WorkflowHelper.moveToStep(task, "stepN", asRepos(repos));

    assert.ok(notifyMock.mock.calls.some(({ arguments: a }) => a.length === 8 && isDeepStrictEqual(a.slice(0, 4), [["p9"], "c1", "task", "t1"]) && typeof a[4] === "string" && typeof a[5] === "string" && a[6] === undefined && objectContains(a[7], { emailImmediate: true, churchAuthored: true })));
  });

  it("does nothing when no person is picked", async () => {
    const repos = buildRepos(steps, { stepN: [{ actionType: "notifyPerson", config: JSON.stringify({ message: "Please call" }) }] });
    const task: Task = { id: "t1", churchId: "c1", workflowId: "wf1", stepId: "stepA", associatedWithType: "person", associatedWithId: "p1", associatedWithLabel: "Donald Clark" };

    await WorkflowHelper.moveToStep(task, "stepN", asRepos(repos));

    assert.equal(notifyMock.mock.callCount(), 0);
  });
});

describe("WorkflowHelper sendText action", () => {
  beforeEach(() => { clearAllMocks(); });

  const steps: FakeStep[] = [
    { id: "stepA", workflowId: "wf1", sort: 1, name: "A" },
    { id: "stepACT", workflowId: "wf1", sort: 2, name: "Auto" }
  ];
  const textAction = { actionType: "sendText", config: JSON.stringify({ message: "Hi {{firstName}}, welcome to {{churchName}}!" }) };
  const newTask = (): Task => ({ churchId: "c1", workflowId: "wf1", stepId: "stepA", associatedWithType: "person", associatedWithId: "p1", associatedWithLabel: "Donald Clark" });
  const historyOf = (task: Task): string[] => JSON.parse(task.data || "{}").history?.map((h: HistoryEntry) => h.message) || [];

  it("sends the step's message to the person's mobile phone", async () => {
    loadPersonMock.mock.mockImplementationOnce(async () => ({ id: "p1", firstName: "Donald", lastName: "Clark", mobilePhone: " 555-0100 " }));
    const repos = buildRepos(steps, { stepACT: [textAction] });
    const task = newTask();

    await WorkflowHelper.moveToStep(task, "stepACT", asRepos(repos));

    assertCalledWith(
      sendPersonTextMock,
      "c1",
      "p1",
      { phoneNumber: "555-0100", firstName: "Donald", lastName: "Clark", displayName: "Donald Clark", donorNumber: undefined },
      "Hi {{firstName}}, welcome to {{churchName}}!",
      "Demo Church",
      {}
    );
    assert.ok(historyOf(task).includes("Text sent"));
  });

  it("passes the person's donor number so {{donorNumber}} resolves", async () => {
    loadPersonMock.mock.mockImplementationOnce(async () => ({ id: "p1", firstName: "Donald", lastName: "Clark", mobilePhone: "555-0100", donorNumber: "1042" }));
    const repos = buildRepos(steps, { stepACT: [textAction] });

    await WorkflowHelper.moveToStep(newTask(), "stepACT", asRepos(repos));

    assert.ok(objectContains(sendPersonTextMock.mock.calls[0].arguments[2], { donorNumber: "1042" }));
  });

  it("skips a person who opted out of texts", async () => {
    loadPersonMock.mock.mockImplementationOnce(async () => ({ id: "p1", firstName: "Donald", mobilePhone: "555-0100", smsOptedOut: 1 }));
    const repos = buildRepos(steps, { stepACT: [textAction] });
    const task = newTask();

    await WorkflowHelper.moveToStep(task, "stepACT", asRepos(repos));

    assert.equal(sendPersonTextMock.mock.callCount(), 0);
    assert.ok(historyOf(task).includes("Text skipped: opted out"));
  });

  it("skips a person with no mobile phone", async () => {
    loadPersonMock.mock.mockImplementationOnce(async () => ({ id: "p1", firstName: "Donald", mobilePhone: "" }));
    const repos = buildRepos(steps, { stepACT: [textAction] });
    const task = newTask();

    await WorkflowHelper.moveToStep(task, "stepACT", asRepos(repos));

    assert.equal(sendPersonTextMock.mock.callCount(), 0);
    assert.ok(!historyOf(task).includes("Text sent"));
    assert.ok(historyOf(task).includes("Text skipped: no mobile phone"));
  });

  it("records a missing provider on the card and keeps running later actions", async () => {
    loadPersonMock.mock.mockImplementationOnce(async () => ({ id: "p1", firstName: "Donald", mobilePhone: "555-0100" }));
    sendPersonTextMock.mock.mockImplementationOnce(async () => ({ ok: false, reason: "no_provider" }));
    const repos = buildRepos(steps, { stepACT: [textAction, { actionType: "addNote", config: JSON.stringify({ note: "after" }) }] });
    const task = newTask();

    await WorkflowHelper.moveToStep(task, "stepACT", asRepos(repos));

    assert.ok(historyOf(task).includes("Action sendText failed: no_provider"));
    assert.ok(historyOf(task).includes("Note: after"));
  });
});

describe("WorkflowHelper sendEmail action", () => {
  beforeEach(() => { clearAllMocks(); });

  const steps: FakeStep[] = [
    { id: "stepA", workflowId: "wf1", sort: 1, name: "A" },
    { id: "stepACT", workflowId: "wf1", sort: 2, name: "Auto" }
  ];

  it("passes the person's first and last name so {{firstName}} resolves", async () => {
    loadPersonMock.mock.mockImplementationOnce(async () => ({ id: "p1", email: "donald@example.com", firstName: "Donald", lastName: "Clark" }));
    const repos = buildRepos(steps, { stepACT: [{ actionType: "sendEmail", config: JSON.stringify({ templateId: "t1" }) }] });
    const task: Task = { churchId: "c1", workflowId: "wf1", stepId: "stepA", associatedWithType: "person", associatedWithId: "p1", associatedWithLabel: "Donald Clark" };

    await WorkflowHelper.moveToStep(task, "stepACT", asRepos(repos));

    assertCalledWith(
      sendTemplatedEmailMock,
      "c1",
      "p1",
      "t1",
      { email: "donald@example.com", firstName: "Donald", lastName: "Clark", displayName: "Donald Clark", donorNumber: undefined },
      "Demo Church",
      undefined,
      {}
    );
  });

  it("passes the person's donor number so {{donorNumber}} resolves", async () => {
    loadPersonMock.mock.mockImplementationOnce(async () => ({ id: "p1", email: "donald@example.com", firstName: "Donald", lastName: "Clark", donorNumber: "1042" }));
    const repos = buildRepos(steps, { stepACT: [{ actionType: "sendEmail", config: JSON.stringify({ templateId: "t1" }) }] });
    const task: Task = { churchId: "c1", workflowId: "wf1", stepId: "stepA", associatedWithType: "person", associatedWithId: "p1", associatedWithLabel: "Donald Clark" };

    await WorkflowHelper.moveToStep(task, "stepACT", asRepos(repos));

    assert.ok(objectContains(sendTemplatedEmailMock.mock.calls[0].arguments[3], { donorNumber: "1042" }));
  });

  it("stores the gift on a donation-started card and fills the gift fields in its email", async () => {
    loadPersonMock.mock.mockImplementationOnce(async () => ({ id: "p1", email: "donald@example.com", firstName: "Donald", lastName: "Clark" }));
    const repos = buildRepos([{ id: "stepACT", workflowId: "wf1", sort: 1, name: "Auto" }], { stepACT: [{ actionType: "sendEmail", config: JSON.stringify({ templateId: "t1" }) }] });
    const event = { type: "donation.created", donationId: "d1", amount: 50, currency: "usd", method: "Check" };

    const card = await WorkflowHelper.addToWorkflow("c1", "wf1", { type: "person", id: "p1", label: "Donald Clark" }, { type: "system", label: "Trigger" }, "t1", asRepos(repos), undefined, 0, event);

    assert.deepEqual(JSON.parse(card?.data || "{}").event, event);
    assertCalledWith(donationExtrasMock, "c1", event, "html");
    assertCalledWith(
      sendTemplatedEmailMock,
      "c1",
      "p1",
      "t1",
      { email: "donald@example.com", firstName: "Donald", lastName: "Clark", displayName: "Donald Clark", donorNumber: undefined },
      "Demo Church",
      undefined,
      { amount: "$50.00", fund: "General Fund" }
    );
  });
});

describe("WorkflowHelper recordAttendance action", () => {
  beforeEach(() => { clearAllMocks(); });

  const steps: FakeStep[] = [
    { id: "stepA", workflowId: "wf1", sort: 1, name: "A" },
    { id: "stepACT", workflowId: "wf1", sort: 2, name: "Auto" }
  ];
  const action = { actionType: "recordAttendance", config: JSON.stringify({ groupId: "g1", groupLabel: "Sunday Night Service" }) };

  it("records the person's attendance at the time the card was created", async () => {
    const repos = buildRepos(steps, { stepACT: [action] });
    const created = new Date("2026-10-25T23:50:00Z");
    const task: Task = { churchId: "c1", workflowId: "wf1", stepId: "stepA", associatedWithType: "person", associatedWithId: "p1", dateCreated: created };

    await WorkflowHelper.moveToStep(task, "stepACT", asRepos(repos));

    assertCalledWith(recordAttendanceMock, "c1", "p1", "g1", created);
    assert.ok(JSON.parse(task.data).history.map((h: HistoryEntry) => h.message).includes("Attendance recorded: Sunday Night Service"));
  });

  it("notes on the card when no scheduled service is in progress", async () => {
    recordAttendanceMock.mock.mockImplementationOnce(async () => (0));
    const repos = buildRepos(steps, { stepACT: [action] });
    const task: Task = { churchId: "c1", workflowId: "wf1", stepId: "stepA", associatedWithType: "person", associatedWithId: "p1" };

    await WorkflowHelper.moveToStep(task, "stepACT", asRepos(repos));

    assert.ok(JSON.parse(task.data).history.map((h: HistoryEntry) => h.message).includes("No scheduled service in progress — attendance not recorded"));
  });

  it("skips a card that is not about a person", async () => {
    const repos = buildRepos(steps, { stepACT: [action] });
    const task: Task = { churchId: "c1", workflowId: "wf1", stepId: "stepA", associatedWithType: "group", associatedWithId: "g9" };

    await WorkflowHelper.moveToStep(task, "stepACT", asRepos(repos));

    assert.equal(recordAttendanceMock.mock.callCount(), 0);
  });
});
