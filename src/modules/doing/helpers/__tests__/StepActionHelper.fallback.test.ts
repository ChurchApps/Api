/** Send Email / Send Text "fallbackToHead": a person with no email and no mobile phone is reached through the household Head. */
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type { Repos } from "../../repositories/Repos.js";
import type { Task, WorkflowStep, WorkflowStepAction } from "../../models/index.js";
import type { HistoryEntry } from "../CardData.js";
import { assertCalledWith } from "../../../../__tests__/assertHelpers.js";

mock.module("@churchapps/apihelper", {
  exports: {
    DateHelper: { addDays: (d: Date, n: number) => new Date(d.getTime() + n * 86400000) },
    UniqueIdHelper: { shortId: () => "id" + Math.random().toString(36).slice(2, 8) }
  }
});

type AsyncFn = (...args: unknown[]) => Promise<unknown>;
const sendTemplatedEmailMock = mock.fn<AsyncFn>(async () => true);
const sendPersonTextMock = mock.fn<AsyncFn>(async () => ({ ok: true }));
const loadPersonMock = mock.fn<AsyncFn>(async () => null);
const loadHouseholdHeadMock = mock.fn<AsyncFn>(async () => null);
const loadChurchMock = mock.fn<AsyncFn>(async () => ({ name: "Demo Church" }));
mock.module("../../../../shared/modules/index.js", {
  exports: {
    getMembershipModuleGateway: () => ({ loadPerson: loadPersonMock, loadHouseholdHead: loadHouseholdHeadMock, loadChurch: loadChurchMock }),
    getMessagingModuleGateway: () => ({ sendTemplatedEmail: sendTemplatedEmailMock, sendPersonText: sendPersonTextMock }),
    getAttendanceModuleGateway: () => ({})
  }
});
mock.module("../../../../shared/webhooks/UrlValidator.js", { exports: { UrlValidator: { validate: mock.fn(async () => null) } } });
mock.module("../../../../shared/webhooks/SafeHttp.js", { exports: { SafeHttp: { postJson: mock.fn(async () => undefined) } } });
mock.module("../../../../shared/helpers/NotificationService.js", { exports: { NotificationService: { createNotifications: mock.fn(async () => undefined) } } });
mock.module("../../../../shared/helpers/Environment.js", { exports: { Environment: { b1AdminRoot: "https://admin.test" } } });
mock.module("../AssignmentWorkflowHelper.js", { exports: { AssignmentWorkflowHelper: { workflowType: "assignmentConfirmation", send: mock.fn(async () => undefined), stopIfResolved: mock.fn(async () => false) } } });
mock.module("../WorkflowHelper.js", { exports: { WorkflowHelper: {} } });
mock.module("../DonationMergeHelper.js", { exports: { DonationMergeHelper: { extras: mock.fn(async () => ({})) } } });
mock.module("../../repositories/index.js", { exports: { Repos: class {} } });

const { StepActionHelper } = await import("../StepActionHelper.js");

const child = { id: "child1", householdId: "h1", firstName: "Grace", lastName: "Clark", displayName: "Grace Clark", email: "", mobilePhone: "" };
const head = { personId: "head1", name: "Donald Clark", email: "donald@example.com", mobilePhone: " 555-0100 ", smsOptedOut: false };
const step: WorkflowStep = { id: "s1", workflowId: "wf1" };

function reposWith(actions: WorkflowStepAction[]) {
  return { workflowStepAction: { loadForStep: mock.fn(async () => actions) } } as unknown as Repos;
}
const emailAction = (fallbackToHead?: boolean): WorkflowStepAction => ({ id: "a1", actionType: "sendEmail", config: JSON.stringify({ templateId: "t1", fallbackToHead }) });
const textAction = (fallbackToHead?: boolean): WorkflowStepAction => ({ id: "a2", actionType: "sendText", config: JSON.stringify({ message: "Happy birthday {{firstName}}!", fallbackToHead }) });
const newTask = (personId = "child1", label = "Grace Clark"): Task => ({ churchId: "c1", workflowId: "wf1", stepId: "s1", associatedWithType: "person", associatedWithId: personId, associatedWithLabel: label });
const historyOf = (task: Task): string[] => JSON.parse(task.data || "{}").history?.map((h: HistoryEntry) => h.message) || [];

describe("StepActionHelper fallbackToHead", () => {
  beforeEach(() => {
    for (const fn of [sendTemplatedEmailMock, sendPersonTextMock, loadPersonMock, loadHouseholdHeadMock, loadChurchMock]) fn.mock.resetCalls();
    loadPersonMock.mock.mockImplementation(async () => child);
    loadHouseholdHeadMock.mock.mockImplementation(async () => head);
  });

  it("with the option off, a person with no email gets nothing and no head lookup", async () => {
    const task = newTask();
    await StepActionHelper.execute(task, step, reposWith([emailAction()]));
    assert.equal(sendTemplatedEmailMock.mock.callCount(), 0);
    assert.equal(loadHouseholdHeadMock.mock.callCount(), 0);
    assert.deepEqual(historyOf(task), []);
  });

  it("emails the head with the family member's name when the option is on", async () => {
    const task = newTask();
    await StepActionHelper.execute(task, step, reposWith([emailAction(true)]));
    assertCalledWith(loadHouseholdHeadMock, "c1", "child1");
    assertCalledWith(
      sendTemplatedEmailMock,
      "c1",
      "head1",
      "t1",
      { email: "donald@example.com", firstName: "Grace", lastName: "Clark", displayName: "Grace Clark", donorNumber: undefined },
      "Demo Church",
      undefined,
      {}
    );
    assert.ok(historyOf(task).includes("Email sent to head of household (Donald Clark)"));
  });

  it("texts the head with the family member's name when the option is on", async () => {
    const task = newTask();
    await StepActionHelper.execute(task, step, reposWith([textAction(true)]));
    assertCalledWith(
      sendPersonTextMock,
      "c1",
      "head1",
      { phoneNumber: "555-0100", firstName: "Grace", lastName: "Clark", displayName: "Grace Clark", donorNumber: undefined },
      "Happy birthday {{firstName}}!",
      "Demo Church",
      {}
    );
    assert.ok(historyOf(task).includes("Text sent to head of household (Donald Clark)"));
  });

  it("does not fall back on the text when the person has an email", async () => {
    loadPersonMock.mock.mockImplementation(async () => ({ ...child, email: "grace@example.com" }));
    const task = newTask();
    await StepActionHelper.execute(task, step, reposWith([textAction(true)]));
    assert.equal(sendPersonTextMock.mock.callCount(), 0);
    assert.equal(loadHouseholdHeadMock.mock.callCount(), 0);
    assert.ok(historyOf(task).includes("Text skipped: no mobile phone"));
  });

  it("still emails the person's own address when it is set", async () => {
    loadPersonMock.mock.mockImplementation(async () => ({ ...child, email: "grace@example.com" }));
    const task = newTask();
    await StepActionHelper.execute(task, step, reposWith([emailAction(true)]));
    assert.equal(sendTemplatedEmailMock.mock.calls[0].arguments[1], "child1");
    assert.ok(historyOf(task).includes("Email sent"));
  });

  it("skips with a history line when there is no head", async () => {
    loadHouseholdHeadMock.mock.mockImplementation(async () => null);
    const task = newTask();
    await StepActionHelper.execute(task, step, reposWith([emailAction(true), textAction(true)]));
    assert.equal(sendTemplatedEmailMock.mock.callCount(), 0);
    assert.equal(sendPersonTextMock.mock.callCount(), 0);
    assert.ok(historyOf(task).includes("Email skipped: no email"));
    assert.ok(historyOf(task).includes("Text skipped: no mobile phone"));
  });

  it("honors the head's text opt-out", async () => {
    loadHouseholdHeadMock.mock.mockImplementation(async () => ({ ...head, smsOptedOut: true }));
    const task = newTask();
    await StepActionHelper.execute(task, step, reposWith([textAction(true)]));
    assert.equal(sendPersonTextMock.mock.callCount(), 0);
    assert.ok(historyOf(task).includes("Text skipped: opted out"));
  });

  it("the head's own card does not fall back (the lookup excludes the person)", async () => {
    loadPersonMock.mock.mockImplementation(async () => ({ ...child, id: "head1", firstName: "Donald", displayName: "Donald Clark" }));
    loadHouseholdHeadMock.mock.mockImplementation(async () => null);
    const task = newTask("head1", "Donald Clark");
    await StepActionHelper.execute(task, step, reposWith([textAction(true)]));
    assertCalledWith(loadHouseholdHeadMock, "c1", "head1");
    assert.equal(sendPersonTextMock.mock.callCount(), 0);
    assert.ok(historyOf(task).includes("Text skipped: no mobile phone"));
  });
});
