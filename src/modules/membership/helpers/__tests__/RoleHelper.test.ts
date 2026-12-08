import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type { Role, RoleMember, RolePermission } from "../../models/index.js";

// ChurchAppsSupport#1426: anyone in any role picks up the Everyone permissions, so a Check-in grant
// on Everyone let every role holder run the kiosk and use its person reads.
const mockRolePermissionSave = mock.fn(async (rp: RolePermission) => rp);

mock.module("../../../../shared/infrastructure/index.js", {
  exports: {
    RepoManager: {
      getRepos: async () => ({
        role: { save: async (r: Role) => ({ ...r, id: "role-" + r.name }) },
        roleMember: { save: async (rm: RoleMember) => rm },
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
    mockRolePermissionSave.mock.resetCalls();
    await new RoleHelper("church1", "user1").init();
  });

  it("does not grant Check-in to Everyone at a new church", () => {
    const everyone = savedPermissions().filter((rp) => rp.roleId === null);
    assert.deepEqual(everyone.map((rp) => `${rp.contentType}/${rp.action}`), ["People/Edit Self"]);
  });
});
