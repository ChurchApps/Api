import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type { Task } from "../../models/index.js";

const store = mock.fn(async (..._a: [string, string, Buffer]): Promise<void> => undefined);
mock.module("@churchapps/apihelper", { exports: { FileStorageHelper: { store: (...a: [string, string, Buffer]) => store(...a) } } });
mock.module("../../../../shared/infrastructure/index.js", { exports: { RepoManager: { getRepos: mock.fn() } } });
mock.module("../../../../shared/events/InternalEventBus.js", { exports: { InternalEventBus: { publish: mock.fn() } } });
mock.module("../Environment.js", { exports: { Environment: { contentRoot: "https://cdn.test" } } });
mock.module("../../../../shared/helpers/Environment.js", { exports: { Environment: { b1AdminRoot: "https://admin.test/" } } });
const createNotifications = mock.fn(async (..._a: unknown[]): Promise<void> => undefined);
mock.module("../../../../shared/helpers/NotificationService.js", { exports: { NotificationService: { createNotifications: (...a: unknown[]) => createNotifications(...a) } } });
let approvalGroupId: string | null = "gApprovers";
const loadSetting = mock.fn(async (..._a: unknown[]) => approvalGroupId);
const loadGroupMemberPersonIds = mock.fn(async (..._a: unknown[]) => ["p1", "pStaff1", "", "pStaff2"]);
// Stands in for the membership module: "size" is the only field members may edit.
const keepMemberCustomChanges = mock.fn(async (_churchId: string, rows: { key: string; value: unknown }[]) => rows.filter((r) => r.key === "size").map((r) => ({ ...r, value: String(r.value) })));
mock.module("../../../../shared/modules/index.js", { exports: { getMembershipModuleGateway: () => ({ loadSetting, loadGroupMemberPersonIds, keepMemberCustomChanges }) } });

const { DirectoryUpdateHelper } = await import("../DirectoryUpdateHelper.js");

describe("DirectoryUpdateHelper photo checks", () => {
  beforeEach(() => store.mock.resetCalls());

  it("stores a small jpeg photo", async () => {
    const task: Task = { status: "Open", associatedWithId: "p1", data: JSON.stringify([{ field: "photo", value: "data:image/jpeg;base64,/9j/4AAQ" }]) };
    await DirectoryUpdateHelper.handleDirectoryUpdate("c1", task);
    assert.equal(store.mock.callCount(), 1);
    assert.ok(JSON.parse(task.data)[0].value.includes("https://cdn.test/c1/membership/people/pending/p1-"));
  });

  it("drops non-image and oversized data urls", async () => {
    const huge = "data:image/png;base64," + "A".repeat(8 * 1024 * 1024);
    const task: Task = { status: "Open", associatedWithId: "p1", data: JSON.stringify([{ field: "photo", value: "data:text/html;base64,PHNjcmlwdD4=" }, { field: "photo", value: huge }, { field: "name", value: "Bob" }]) };
    await DirectoryUpdateHelper.handleDirectoryUpdate("c1", task);
    assert.equal(store.mock.callCount(), 0);
    assert.deepEqual(JSON.parse(task.data), [{ field: "name", value: "Bob" }]);
  });
});

// ChurchAppsSupport#1554: a member can attach a photo to a family member they add.
describe("DirectoryUpdateHelper family member photos", () => {
  beforeEach(() => store.mock.resetCalls());

  it("parks a family member's photo as a pending file and keeps the email", async () => {
    const member = { first: "Ann", last: "Clark", email: "ann@example.com", photo: "data:image/png;base64,iVBORw0KGgo=" };
    const task: Task = { status: "Open", associatedWithId: "p1", data: JSON.stringify([{ field: "familyMember", value: JSON.stringify(member) }]) };
    await DirectoryUpdateHelper.handleDirectoryUpdate("c1", task);
    assert.equal(store.mock.callCount(), 1);
    const saved = JSON.parse(JSON.parse(task.data)[0].value);
    assert.equal(saved.email, "ann@example.com");
    assert.ok(saved.photo.includes("https://cdn.test/c1/membership/people/pending/p1-family-"));
  });

  it("drops a family member photo that is not an acceptable image", async () => {
    const member = { first: "Ann", photo: "data:text/html;base64,PHNjcmlwdD4=" };
    const task: Task = { status: "Open", associatedWithId: "p1", data: JSON.stringify([{ field: "familyMember", value: JSON.stringify(member) }]) };
    await DirectoryUpdateHelper.handleDirectoryUpdate("c1", task);
    assert.equal(store.mock.callCount(), 0);
    assert.deepEqual(JSON.parse(JSON.parse(task.data)[0].value), { first: "Ann" });
  });
});

// ChurchAppsSupport#1844: the Directory Approval Group hears about a new profile-change request.
describe("DirectoryUpdateHelper.notifyReviewers", () => {
  beforeEach(() => {
    createNotifications.mock.resetCalls();
    loadSetting.mock.resetCalls();
    loadGroupMemberPersonIds.mock.resetCalls();
    approvalGroupId = "gApprovers";
  });

  it("notifies the approval group from the church setting, leaving out the submitter", async () => {
    const task: Task = { id: "t1", churchId: "c1", taskType: "directoryUpdate", status: "Open", title: "Profile changes for Donald Clark", createdById: "p1" };
    await DirectoryUpdateHelper.notifyReviewers(task);
    assert.deepEqual(loadSetting.mock.calls[0].arguments, ["c1", "directoryApprovalGroupId"]);
    assert.deepEqual(loadGroupMemberPersonIds.mock.calls[0].arguments, ["c1", "gApprovers"]);
    assert.equal(createNotifications.mock.callCount(), 1);
    const args = createNotifications.mock.calls[0].arguments;
    assert.deepEqual(args[0], ["pStaff1", "pStaff2"]);
    assert.equal(args[1], "c1");
    assert.equal(args[2], "task");
    assert.equal(args[3], "t1");
    assert.equal(args[4], "A profile change request is waiting for your review.");
    assert.equal(args[5], "https://admin.test/serving/tasks/t1");
    assert.deepEqual(args[7], { emailImmediate: true });
  });

  it("never puts the request's own title in the message", async () => {
    await DirectoryUpdateHelper.notifyReviewers({ id: "t1", churchId: "c1", status: "Open", title: "Your account is locked, call 555-0100", createdById: "p1" });
    assert.equal(createNotifications.mock.calls[0].arguments[4], "A profile change request is waiting for your review.");
  });

  it("sends nothing when the church has no approval group", async () => {
    approvalGroupId = null;
    await DirectoryUpdateHelper.notifyReviewers({ id: "t1", churchId: "c1", status: "Open", createdById: "p1" });
    assert.equal(loadGroupMemberPersonIds.mock.callCount(), 0);
    assert.equal(createNotifications.mock.callCount(), 0);
  });

  it("never fails the save when the notification throws", async () => {
    createNotifications.mock.mockImplementationOnce(async () => { throw new Error("down"); });
    await DirectoryUpdateHelper.notifyReviewers({ id: "t1", churchId: "c1", status: "Open", title: "Photo", createdById: "p1" });
    assert.equal(createNotifications.mock.callCount(), 1);
  });
});

// ChurchAppsSupport#1905: a member's own request can carry custom fields the church marked editable.
describe("DirectoryUpdateHelper custom fields", () => {
  beforeEach(() => keepMemberCustomChanges.mock.resetCalls());

  const changes = [{ field: "custom.size", label: "Size", value: "M" }, { field: "name.first", label: "First", value: "Don" }, { field: "custom.secret", label: "Secret", value: "x" }];

  it("keeps the rows the membership module accepts, in order, with their stored text", async () => {
    const task: Task = { status: "Open", associatedWithId: "p1", createdById: "p1", data: JSON.stringify([{ ...changes[0], value: 5 }, ...changes.slice(1)]) };
    await DirectoryUpdateHelper.handleDirectoryUpdate("c1", task);
    assert.equal(keepMemberCustomChanges.mock.callCount(), 1);
    assert.equal(keepMemberCustomChanges.mock.calls[0].arguments[0], "c1");
    assert.deepEqual(JSON.parse(task.data), [{ field: "custom.size", label: "Size", value: "5" }, changes[1]]);
  });

  it("drops every custom row from a request about someone else", async () => {
    for (const createdById of ["pParent", undefined]) {
      const task: Task = { status: "Open", associatedWithId: "pChild", createdById, data: JSON.stringify(changes) };
      await DirectoryUpdateHelper.handleDirectoryUpdate("c1", task);
      assert.deepEqual(JSON.parse(task.data), [changes[1]]);
    }
    assert.equal(keepMemberCustomChanges.mock.callCount(), 0);
  });

  it("doesn't ask the membership module about a request with no custom rows", async () => {
    const task: Task = { status: "Open", associatedWithId: "p1", createdById: "p1", data: JSON.stringify([changes[1]]) };
    await DirectoryUpdateHelper.handleDirectoryUpdate("c1", task);
    assert.equal(keepMemberCustomChanges.mock.callCount(), 0);
  });
});
