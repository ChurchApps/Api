import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type { UserChurch } from "../../models/index.js";
import { assertCalledWith } from "../../../../__tests__/assertHelpers.js";

// Issue #1251: two people in a church share an email. Adding the second one to a role created
// a user that createForNewUser linked to whichever person the database returned first, and the
// admin's later POST /userchurch for the chosen person was ignored because a link already existed.

const mockRows: { personId: string; churchId: string; email?: string }[] = [];
const mockSave = mock.fn(async (uc: UserChurch) => uc);

const actualKysely = await import("kysely");
mock.module("kysely", {
  exports: {
    ...actualKysely,
    sql: (parts: TemplateStringsArray, ...values: unknown[]) => ({
      execute: async () => {
        const text = parts.join("?");
        if (text.includes("FROM churches")) return { rows: [{ id: values[0] }] };
        if (text.includes("FROM people")) return { rows: mockRows.filter(r => r.churchId === values[0] && r.email?.toLowerCase() === String(values[1]).toLowerCase()).slice(0, 2) };
        return { rows: [] };
      }
    })
  }
});
mock.module("../../../../shared/infrastructure/demo/ChurchStore.js", { exports: { demoStore: () => ({ current: () => ({ church: "church1", sqlite: true }), run: async (_church: string, fn: () => unknown) => fn() }) } });
mock.module("../../db/index.js", { exports: { getDb: () => ({}) } });
mock.module("../../../../shared/infrastructure/index.js", { exports: { RepoManager: { getRepos: async () => ({ userChurch: { save: mockSave } }) } } });

const { UserChurchHelper } = await import("../UserChurchHelper.js");

describe("UserChurchHelper.createForNewUser", () => {
  beforeEach(() => {
    mockRows.length = 0;
    mockSave.mock.resetCalls();
  });

  it("does not guess when two people in a church share the email", async () => {
    mockRows.push({ personId: "mickey", churchId: "church1", email: "a@b.com" }, { personId: "carol", churchId: "church1", email: "a@b.com" });
    await UserChurchHelper.createForNewUser("user1", "a@b.com", "church1");
    assert.equal(mockSave.mock.callCount(), 0);
  });

  it("links only the unique match in the selected church", async () => {
    mockRows.push({ personId: "p1", churchId: "church1", email: "a@b.com" }, { personId: "p2", churchId: "church2", email: "a@b.com" }, { personId: "p3", churchId: "church2", email: "a@b.com" });
    await UserChurchHelper.createForNewUser("user1", "a@b.com", "church1");
    assert.equal(mockSave.mock.callCount(), 1);
    assertCalledWith(mockSave, { userId: "user1", churchId: "church1", personId: "p1" });
  });

  it("does not cross the current church boundary", async () => {
    mockRows.push({ personId: "p1", churchId: "church1", email: "a@b.com" });
    await UserChurchHelper.createForNewUser("user1", "a@b.com", "church2");
    assert.equal(mockSave.mock.callCount(), 0);
  });
});
