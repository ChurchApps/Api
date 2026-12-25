import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type { Task } from "../../models/index.js";
import { assertCalledWith } from "../../../../__tests__/assertHelpers.js";

// Untyped jest.fn() equivalents; tests recreate them in beforeEach for jest's mockReset().
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyFn = (...args: any[]) => any;
const newMock = (impl: AnyFn = () => undefined) => mock.fn<AnyFn>(impl);
// Global call order of anonymizePerson vs notify, for jest's invocationCallOrder.
let callOrder: string[] = [];
let loadSetting = newMock();
let loadGroup = newMock();
let loadPerson = newMock();
let loadGroupMemberPersonIds = newMock();
let anonymizePerson = newMock();
mock.module("../../../../shared/modules/index.js", {
  exports: {
    getMembershipModuleGateway: () => ({
      loadSetting: (...a: unknown[]) => loadSetting(...a),
      loadGroup: (...a: unknown[]) => loadGroup(...a),
      loadPerson: (...a: unknown[]) => loadPerson(...a),
      loadGroupMemberPersonIds: (...a: unknown[]) => loadGroupMemberPersonIds(...a),
      anonymizePerson: (...a: unknown[]) => { callOrder.push("anonymizePerson"); return anonymizePerson(...a); }
    })
  }
});

let notifyMock = newMock(async () => undefined);
mock.module("../../../../shared/helpers/NotificationService.js", { exports: { NotificationService: { createNotifications: (...args: unknown[]) => { callOrder.push("notify"); return notifyMock(...args); } } } });
mock.module("../../../../shared/helpers/Environment.js", { exports: { Environment: { b1AdminRoot: "https://admin.test" } } });

const { AccountDeletionHelper } = await import("../AccountDeletionHelper.js");

const au = { churchId: "c1", personId: "p1", firstName: "Donald", lastName: "Clark" };

const now = new Date("2026-03-31T12:00:00.000Z");
const daysAgo = (days: number) => new Date(now.getTime() - days * 86400000);

function openTask(overrides: Record<string, unknown> = {}) {
  return {
    id: "t1",
    churchId: "c1",
    taskType: "accountDeletion",
    status: "Open",
    associatedWithType: "person",
    associatedWithId: "p1",
    associatedWithLabel: "Donald Clark",
    createdByType: "person",
    createdById: "p1",
    createdByLabel: "Donald Clark",
    assignedToType: "group",
    assignedToId: "g9",
    assignedToLabel: "Staff",
    title: "Account deletion request from Donald Clark",
    data: JSON.stringify({ outcome: "pending" }),
    dateCreated: daysAgo(2),
    ...overrides
  };
}

describe("AccountDeletionHelper.prepareRequest", () => {
  beforeEach(() => {
    loadSetting = newMock();
    loadGroup = newMock();
    loadPerson = newMock(async () => ({ id: "p1", displayName: "Donald Clark" }));
  });

  it("refuses when the church has no approval group configured", async () => {
    loadSetting.mock.mockImplementation(async () => null);
    const result = await AccountDeletionHelper.prepareRequest(au, { title: "x" });
    assert.ok(result.error);
  });

  it("targets the caller and routes the request to the approval group, ignoring client-supplied identity", async () => {
    loadSetting.mock.mockImplementation(async () => "g9");
    loadGroup.mock.mockImplementation(async () => ({ id: "g9", name: "Staff" }));
    const task: Task = { id: "existing", associatedWithId: "someoneElse", assignedToType: "person", assignedToId: "admin", status: "Closed", taskType: "directoryUpdate" };
    const result = await AccountDeletionHelper.prepareRequest(au, task);
    assert.equal(result.error, undefined);
    assertCalledWith(loadSetting, "c1", "directoryApprovalGroupId");
    assert.equal(task.id, undefined);
    assert.equal(task.taskType, "accountDeletion");
    assert.equal(task.status, "Open");
    assert.equal(task.associatedWithType, "person");
    assert.equal(task.associatedWithId, "p1");
    assert.equal(task.associatedWithLabel, "Donald Clark");
    assert.equal(task.createdByType, "person");
    assert.equal(task.createdById, "p1");
    assert.equal(task.assignedToType, "group");
    assert.equal(task.assignedToId, "g9");
    assert.equal(task.assignedToLabel, "Staff");
    assert.ok(task.title.includes("Donald Clark"));
    assert.ok(task.dueDate instanceof Date);
  });
});

describe("AccountDeletionHelper.completeDecision", () => {
  let repos: { task: { save: ReturnType<typeof newMock> } };

  beforeEach(() => {
    callOrder = [];
    notifyMock = newMock(async () => undefined);
    anonymizePerson = newMock(async () => undefined);
    loadPerson = newMock(async () => ({ id: "p1", email: "donald@example.com", displayName: "Donald Clark" }));
    repos = { task: { save: newMock(async (t: Task) => t) } };
  });

  it("refuses a rejection that has no reason", async () => {
    const result = await AccountDeletionHelper.completeDecision(openTask(), { outcome: "rejected" }, repos);
    assert.match(result.error, /reason/i);
    assert.equal(repos.task.save.mock.callCount(), 0);
    assert.equal(anonymizePerson.mock.callCount(), 0);
    assert.equal(notifyMock.mock.callCount(), 0);
  });

  it("refuses a rejection whose reason is too short", async () => {
    const result = await AccountDeletionHelper.completeDecision(openTask(), { outcome: "rejected", reason: "no" }, repos);
    assert.match(result.error, /reason/i);
    assert.equal(repos.task.save.mock.callCount(), 0);
  });

  it("closes a rejection, keeps the record, and tells the member why", async () => {
    const reason = "We are required by law to keep donation records.";
    const result = await AccountDeletionHelper.completeDecision(openTask(), { outcome: "rejected", reason }, repos);
    assert.equal(result.error, undefined);
    assert.equal(anonymizePerson.mock.callCount(), 0);
    assert.equal(repos.task.save.mock.callCount(), 1);
    const saved = repos.task.save.mock.calls[0].arguments[0];
    assert.equal(saved.status, "Closed");
    const data = JSON.parse(saved.data);
    assert.equal(data.outcome, "rejected");
    assert.equal(data.reason, reason);
    assert.equal(notifyMock.mock.callCount(), 1);
    const [ids, churchId, contentType, contentId, message] = notifyMock.mock.calls[0].arguments;
    assert.deepEqual(ids, ["p1"]);
    assert.equal(churchId, "c1");
    assert.equal(contentType, "task");
    assert.equal(contentId, "t1");
    assert.ok(message.includes(reason));
    assert.match(message, /supervisory|authority|complain/i);
  });

  it("anonymizes first on approve, then tells the member using the email snapshot", async () => {
    const result = await AccountDeletionHelper.completeDecision(openTask(), { outcome: "approved" }, repos);
    assert.equal(result.error, undefined);
    assertCalledWith(anonymizePerson, "c1", "p1");
    assert.equal(repos.task.save.mock.callCount(), 1);
    assert.equal(JSON.parse(repos.task.save.mock.calls[0].arguments[0].data).outcome, "approved");
    assert.ok(notifyMock.mock.callCount() > 0);
    const call = notifyMock.mock.calls[0].arguments;
    assert.deepEqual(call[0], ["p1"]);
    assert.match(call[4], /anonymized|removed/i);
    assert.equal(call[7].emailImmediate, true);
    assert.ok(call[7].emailByPerson.p1.subject);
    assert.ok(callOrder.indexOf("anonymizePerson") > -1 && callOrder.indexOf("anonymizePerson") < callOrder.indexOf("notify"));
  });

  it("does not close the task if anonymize fails", async () => {
    anonymizePerson.mock.mockImplementation(async () => { throw new Error("db down"); });
    const result = await AccountDeletionHelper.completeDecision(openTask(), { outcome: "approved" }, repos);
    assert.ok(result.error);
    assert.equal(repos.task.save.mock.callCount(), 0);
  });
});

describe("AccountDeletionHelper.notifyReviewers", () => {
  beforeEach(() => {
    notifyMock = newMock(async () => undefined);
    loadGroupMemberPersonIds = newMock(async () => ["s1", "s2", "p1"]);
  });

  it("pings the approval group except the requester", async () => {
    await AccountDeletionHelper.notifyReviewers(openTask());
    assertCalledWith(loadGroupMemberPersonIds, "c1", "g9");
    assert.equal(notifyMock.mock.callCount(), 1);
    const [ids, , , , message, link] = notifyMock.mock.calls[0].arguments;
    assert.deepEqual(ids.sort(), ["s1", "s2"]);
    assert.match(message, /Donald Clark/);
    assert.equal(link, "https://admin.test/serving/tasks/t1");
  });
});

describe("AccountDeletionHelper.remindPending", () => {
  let repos: { task: { loadOpenAccountDeletions: ReturnType<typeof newMock>; save: ReturnType<typeof newMock> } };

  beforeEach(() => {
    notifyMock = newMock(async () => undefined);
    loadGroupMemberPersonIds = newMock(async () => ["s1"]);
    repos = {
      task: {
        loadOpenAccountDeletions: newMock(),
        save: newMock(async (t: Task) => t)
      }
    };
  });

  it("does not remind a request filed fewer than 21 days ago", async () => {
    repos.task.loadOpenAccountDeletions.mock.mockImplementation(async () => [openTask({ dateCreated: new Date(daysAgo(21).getTime() + 1) })]);
    const result = await AccountDeletionHelper.remindPending(repos, now);
    assert.equal(result.reminded, 0);
    assert.equal(notifyMock.mock.callCount(), 0);
  });

  it("reminds the approval group once a request is 21 days old", async () => {
    repos.task.loadOpenAccountDeletions.mock.mockImplementation(async () => [openTask({ dateCreated: daysAgo(21) })]);
    const result = await AccountDeletionHelper.remindPending(repos, now);
    assert.equal(result.reminded, 1);
    assert.equal(notifyMock.mock.callCount(), 1);
    assert.deepEqual(notifyMock.mock.calls[0].arguments[0], ["s1"]);
    assert.match(notifyMock.mock.calls[0].arguments[4], /30 days|still open/i);
    const saved = repos.task.save.mock.calls[0].arguments[0];
    assert.equal(JSON.parse(saved.data).reminderCount, 1);
  });

  it("does not remind again until 27 days, then sends a second reminder", async () => {
    const once = openTask({ dateCreated: daysAgo(22), data: JSON.stringify({ outcome: "pending", reminderCount: 1 }) });
    repos.task.loadOpenAccountDeletions.mock.mockImplementation(async () => [once]);
    assert.equal((await AccountDeletionHelper.remindPending(repos, now)).reminded, 0);

    repos.task.loadOpenAccountDeletions.mock.mockImplementation(async () => [openTask({ dateCreated: daysAgo(27), data: JSON.stringify({ outcome: "pending", reminderCount: 1 }) })]);
    assert.equal((await AccountDeletionHelper.remindPending(repos, now)).reminded, 1);
    assert.equal(JSON.parse(repos.task.save.mock.calls[0].arguments[0].data).reminderCount, 2);
  });
});
