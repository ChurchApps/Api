import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type { Task } from "../../models/index.js";
import { assertCalledWith, objectContains } from "../../../../__tests__/assertHelpers.js";

type Fn = ReturnType<typeof mock.fn>;
const save = mock.fn(async (t: Task) => ({ ...t, id: t.id || "task-" + t.assignedToId }));
// mockReset() targets: recreated in beforeEach and reached through wrappers.
let loadOpenByTaskType: Fn;
mock.module("../../../../shared/infrastructure/index.js", { exports: { RepoManager: { getRepos: mock.fn(async () => ({ task: { save, loadOpenByTaskType: (...args: unknown[]) => loadOpenByTaskType(...args) } })) } } });

let publish: Fn;
mock.module("../../../../shared/events/InternalEventBus.js", { exports: { InternalEventBus: { publish: (...args: unknown[]) => publish(...args) } } });

let loadGroupLeaderPersonIds: Fn;
let loadPersonIdsWithPermission: Fn;
let loadGroup: Fn;
let loadPeople: Fn;
let createNotifications: Fn;
mock.module("../../../../shared/helpers/NotificationService.js", { exports: { NotificationService: { createNotifications: (...args: unknown[]) => createNotifications(...args) } } });
mock.module("../../../../shared/helpers/Environment.js", { exports: { Environment: { b1AdminRoot: "https://admin.example.test/" } } });

mock.module("../../../../shared/modules/index.js", {
  exports: {
    getMembershipModuleGateway: () => ({
      loadGroupLeaderPersonIds: (...args: unknown[]) => loadGroupLeaderPersonIds(...args),
      loadPersonIdsWithPermission: (...args: unknown[]) => loadPersonIdsWithPermission(...args),
      loadGroup: (...args: unknown[]) => loadGroup(...args),
      loadPeople: (...args: unknown[]) => loadPeople(...args)
    })
  }
});

const { GroupJoinRequestTaskHelper } = await import("../GroupJoinRequestTaskHelper.js");

const payload = { id: "req1", groupId: "g1", personId: "p-req", message: "Please let me in" };
const savedArg = (i: number) => save.mock.calls[i].arguments[0];

describe("GroupJoinRequestTaskHelper", () => {
  beforeEach(() => {
    save.mock.resetCalls();
    loadOpenByTaskType = mock.fn();
    publish = mock.fn();
    createNotifications = mock.fn();
    loadGroupLeaderPersonIds = mock.fn();
    loadPersonIdsWithPermission = mock.fn();
    loadGroup = mock.fn(async () => ({ id: "g1", name: "Community Service Team" }));
    loadPeople = mock.fn(async () => [
      { id: "p-req", displayName: "Rachel Martin" },
      { id: "p-lead", displayName: "Demo User" },
      { id: "p-admin", displayName: "Staff Admin" }
    ]);
  });

  it("creates one Open task per group leader, not for the requester", async () => {
    loadGroupLeaderPersonIds.mock.mockImplementation(async () => ["p-lead", "p-req", "p-lead"]);
    const tasks = await GroupJoinRequestTaskHelper.createJoinRequestTask("c1", payload);
    assert.equal(loadPersonIdsWithPermission.mock.callCount(), 0);
    assert.equal(tasks.length, 1);
    assert.equal(save.mock.callCount(), 1);
    const saved = savedArg(0);
    assert.equal(saved.taskType, "groupJoinRequest");
    assert.equal(saved.status, "Open");
    assert.equal(saved.assignedToType, "person");
    assert.equal(saved.assignedToId, "p-lead");
    assert.equal(saved.assignedToLabel, "Demo User");
    assert.equal(saved.associatedWithId, "p-req");
    assert.equal(saved.createdById, "p-req");
    assert.equal(saved.title, "Rachel Martin requested to join Community Service Team");
    assert.equal(JSON.parse(saved.data).requestId, "req1");
    assert.equal(JSON.parse(saved.data).message, "Please let me in");
    assert.ok(publish.mock.calls.some((c) => c.arguments.length === 3 && c.arguments[0] === "c1" && c.arguments[1] === "task.updated" && objectContains(c.arguments[2], { assignedToId: "p-lead" })));
  });

  it("falls back to groupMembers.edit staff when the group has no leader", async () => {
    loadGroupLeaderPersonIds.mock.mockImplementation(async () => []);
    loadPersonIdsWithPermission.mock.mockImplementation(async () => ["p-admin", "p-req"]);
    const tasks = await GroupJoinRequestTaskHelper.createJoinRequestTask("c1", payload);
    assertCalledWith(loadPersonIdsWithPermission, "c1", "Group Members", "Edit");
    assert.equal(tasks.length, 1);
    assert.equal(savedArg(0).assignedToId, "p-admin");
  });

  // Issue #1109: self-registered churches only ever get a "Domain Admins" role holding
  // {contentType: "Domain", action: "Admin"} - no literal "Group Members"/"Edit" row is
  // ever written, so the staff fallback above finds nobody and leaderless groups produced
  // no task at all.
  it("falls back to domain admins when there is no leader and no groupMembers.edit staff", async () => {
    loadGroupLeaderPersonIds.mock.mockImplementation(async () => []);
    loadPersonIdsWithPermission.mock.mockImplementation(async (_churchId: string, contentType: string, action: string) => {
      if (contentType === "Domain" && action === "Admin") return ["p-admin", "p-req"];
      return [];
    });
    const tasks = await GroupJoinRequestTaskHelper.createJoinRequestTask("c1", payload);
    assertCalledWith(loadPersonIdsWithPermission, "c1", "Group Members", "Edit");
    assertCalledWith(loadPersonIdsWithPermission, "c1", "Domain", "Admin");
    assert.equal(tasks.length, 1);
    assert.equal(savedArg(0).assignedToId, "p-admin");
  });

  // Issue 1136: the join-request controller only alerts group leaders. When a group has no
  // leader the task goes to staff/admins, but nobody was sent a notification about it.
  it("notifies the staff fallback assignees when the group has no leader", async () => {
    loadGroupLeaderPersonIds.mock.mockImplementation(async () => []);
    loadPersonIdsWithPermission.mock.mockImplementation(async () => ["p-admin", "p-req"]);
    await GroupJoinRequestTaskHelper.createJoinRequestTask("c1", payload);
    assert.equal(createNotifications.mock.callCount(), 1);
    assertCalledWith(
      createNotifications,
      ["p-admin"],
      "c1",
      "groupJoinRequest",
      "req1",
      "Rachel Martin requested to join Community Service Team",
      "https://admin.example.test/serving/tasks/task-p-admin",
      "p-req"
    );
  });

  it("does not notify leaders a second time - the controller already alerts them", async () => {
    loadGroupLeaderPersonIds.mock.mockImplementation(async () => ["p-lead"]);
    await GroupJoinRequestTaskHelper.createJoinRequestTask("c1", payload);
    assert.equal(createNotifications.mock.callCount(), 0);
  });

  it("still creates the task when the notification fails", async () => {
    loadGroupLeaderPersonIds.mock.mockImplementation(async () => []);
    loadPersonIdsWithPermission.mock.mockImplementation(async () => ["p-admin"]);
    createNotifications.mock.mockImplementation(async () => { throw new Error("push down"); });
    const tasks = await GroupJoinRequestTaskHelper.createJoinRequestTask("c1", payload);
    assert.equal(tasks.length, 1);
  });

  it("creates nothing when there is nobody to assign", async () => {
    loadGroupLeaderPersonIds.mock.mockImplementation(async () => []);
    loadPersonIdsWithPermission.mock.mockImplementation(async () => []);
    const tasks = await GroupJoinRequestTaskHelper.createJoinRequestTask("c1", payload);
    assert.deepEqual(tasks, []);
    assert.equal(save.mock.callCount(), 0);
  });

  it("closes only open tasks for that request id", async () => {
    loadOpenByTaskType.mock.mockImplementation(async () => [
      { id: "t1", data: JSON.stringify({ requestId: "req1" }), status: "Open" },
      { id: "t2", data: JSON.stringify({ requestId: "other" }), status: "Open" },
      { id: "t3", data: "not-json", status: "Open" }
    ]);
    await GroupJoinRequestTaskHelper.closeJoinRequestTask("c1", { id: "req1" });
    assert.equal(save.mock.callCount(), 1);
    assert.equal(savedArg(0).id, "t1");
    assert.equal(savedArg(0).status, "Closed");
    assert.ok(savedArg(0).dateClosed instanceof Date);
  });

  it("does not scan tasks when the decided payload has no request id", async () => {
    await GroupJoinRequestTaskHelper.closeJoinRequestTask("c1", { personId: "p-req" });
    assert.equal(loadOpenByTaskType.mock.callCount(), 0);
  });

  it("routes bus events to create and close", async () => {
    loadGroupLeaderPersonIds.mock.mockImplementation(async () => ["p-lead"]);
    await GroupJoinRequestTaskHelper.onEvent("c1", "group.member.requested", payload);
    assert.ok(save.mock.callCount() > 0);
    save.mock.resetCalls();
    loadOpenByTaskType.mock.mockImplementation(async () => [{ id: "t1", data: JSON.stringify({ requestId: "req1" }), status: "Open" }]);
    await GroupJoinRequestTaskHelper.onEvent("c1", "group.joinRequest.decided", { id: "req1" });
    assert.equal(savedArg(0).status, "Closed");
  });
});
