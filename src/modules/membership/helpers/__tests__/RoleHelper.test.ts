import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type { Role, RoleMember, RolePermission } from "../../models/index.js";

// ChurchAppsSupport#1426: anyone in any role picks up the Everyone permissions, so a Check-in grant
// on Everyone let every role holder run the kiosk and use its person reads.
const mockRoleMemberSave = mock.fn(async (rm: RoleMember) => rm);
const mockRolePermissionSave = mock.fn(async (rp: RolePermission) => rp);

mock.module("../../../../shared/infrastructure/index.js", {
  exports: {
    RepoManager: {
      getRepos: async () => ({
        role: { save: async (r: Role) => ({ ...r, id: "role-" + r.name }) },
        roleMember: { save: mockRoleMemberSave },
        rolePermission: { save: mockRolePermissionSave }
      })
    }
  }
});
mock.module("../../models/index.js", { exports: { RolePermission: class { constructor(data: Partial<RolePermission>) { Object.assign(this, data); } } } });

const { RoleHelper } = await import("../RoleHelper.js");

const savedPermissions = () => mockRolePermissionSave.mock.calls.map(c => c.arguments[0]);

describe("RoleHelper.init", () => {
  beforeEach(async () => {
    mockRoleMemberSave.mock.resetCalls();
    mockRolePermissionSave.mock.resetCalls();
    await new RoleHelper("church1", "user1").init();
  });

  it("adds the founder to the two initial roles with only their intended grants", () => {
    const members = mockRoleMemberSave.mock.calls.map((call) => call.arguments[0]);
    const grants = savedPermissions().filter((permission) => permission.roleId !== null);
    assert.equal(members.length, 2);
    assert.equal(grants.length, 2);
    for (const [roleId, contentType, action] of [
      ["role-Domain Admins", "Domain", "Admin"],
      ["role-All Members", "People", "View Members"]
    ]) {
      const member = members.find((entry) => entry.roleId === roleId);
      assert.deepEqual(member, { churchId: "church1", roleId, userId: "user1", addedBy: "user1" });
      const grant = grants.find((entry) => entry.roleId === roleId);
      assert.deepEqual({ ...grant }, { churchId: "church1", roleId, apiName: "MembershipApi", contentType, action });
    }
  });

  it("does not grant Check-in to Everyone at a new church", () => {
    const everyone = savedPermissions().filter((rp) => rp.roleId === null);
    assert.deepEqual(everyone.map((rp) => `${rp.contentType}/${rp.action}`), ["People/Edit Self"]);
  });
});
