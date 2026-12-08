import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type { UserChurch } from "../../models/index.js";
import { assertCalledWith } from "../../../../__tests__/assertHelpers.js";

// Issue #1251: two people in a church share an email. Adding the second one to a role created
// a user that createForNewUser linked to whichever person the database returned first, and the
// admin's later POST /userchurch for the chosen person was ignored because a link already existed.

const mockRows: { personId: string; churchId: string }[] = [];
const mockSave = mock.fn(async (uc: UserChurch) => uc);

const actualKysely = await import("kysely");
mock.module("kysely", { exports: { ...actualKysely, sql: () => ({ execute: async () => ({ rows: mockRows }) }) } });
mock.module("../../db/index.js", { exports: { getDb: () => ({}) } });
mock.module("../../../../shared/infrastructure/index.js", { exports: { RepoManager: { getRepos: async () => ({ userChurch: { save: mockSave } }) } } });

const { UserChurchHelper } = await import("../UserChurchHelper.js");

describe("UserChurchHelper.createForNewUser", () => {
  beforeEach(() => {
    mockRows.length = 0;
    mockSave.mock.resetCalls();
  });

  it("does not guess when two people in a church share the email", async () => {
    mockRows.push({ personId: "mickey", churchId: "church1" }, { personId: "carol", churchId: "church1" });
    await UserChurchHelper.createForNewUser("user1", "mickey.cm@gmail.com");
    assert.equal(mockSave.mock.callCount(), 0);
  });

  it("links the only matching person in each church", async () => {
    mockRows.push({ personId: "p1", churchId: "church1" }, { personId: "p2", churchId: "church2" }, { personId: "p3", churchId: "church2" });
    await UserChurchHelper.createForNewUser("user1", "a@b.com");
    assert.equal(mockSave.mock.callCount(), 1);
    assertCalledWith(mockSave, { userId: "user1", churchId: "church1", personId: "p1" });
  });
});
