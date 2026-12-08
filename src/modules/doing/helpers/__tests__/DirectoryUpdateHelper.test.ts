import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type { Task } from "../../models/index.js";

const store = mock.fn(async (..._a: [string, string, Buffer]): Promise<void> => undefined);
mock.module("@churchapps/apihelper", { exports: { FileStorageHelper: { store: (...a: [string, string, Buffer]) => store(...a) } } });
mock.module("../../../../shared/infrastructure/index.js", { exports: { RepoManager: { getRepos: mock.fn() } } });
mock.module("../../../../shared/events/InternalEventBus.js", { exports: { InternalEventBus: { publish: mock.fn() } } });
mock.module("../Environment.js", { exports: { Environment: { contentRoot: "https://cdn.test" } } });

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
