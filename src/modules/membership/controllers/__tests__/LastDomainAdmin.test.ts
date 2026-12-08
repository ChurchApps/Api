import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";
import { assertCalledWith } from "../../../../__tests__/assertHelpers.js";
import type { MembershipBaseController } from "../MembershipBaseController.js";
mock.module("../MembershipBaseController.js", { exports: { MembershipBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../helpers/index.js", { exports: { Permissions: { roles: { view: "rView", edit: "rEdit" }, server: { admin: "admin" } } } });

const { RoleController } = await import("../RoleController.js");
const { RoleMemberController } = await import("../RoleMemberController.js");

type JsonResult = { obj: unknown; status: number };

const req = {} as express.Request;
const res = {} as express.Response;

function wire<T extends MembershipBaseController>(controller: T, repos: Record<string, unknown>): T {
  const au = { id: "u1", churchId: "c1", checkAccess: () => true };
  Object.assign(controller, {
    repos,
    actionWrapper: (_req: express.Request, _res: express.Response, action: (user: typeof au) => unknown) => action(au),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return controller;
}

function roleRepos(roleName: string, sole: boolean) {
  return {
    role: { loadById: mock.fn(async () => ({ id: "r1", churchId: "c1", name: roleName })), delete: mock.fn() },
    rolePermission: { deleteForRole: mock.fn() },
    roleMember: {
      loadById: mock.fn(async () => ({ id: "rm1", churchId: "c1", roleId: "r1", userId: "u1" })),
      isSoleDomainAdmin: mock.fn(async () => sole),
      delete: mock.fn(),
      deleteSelf: mock.fn(),
      deleteForRole: mock.fn()
    }
  };
}

describe("Removing the last Domain Admin", () => {
  it("refuses to delete the only Domain Admins membership", async () => {
    const repos = roleRepos("Domain Admins", true);
    const result = (await wire(new RoleMemberController(), repos).delete("rm1", req, res)) as JsonResult;
    assert.equal(result.status, 400);
    assert.equal(repos.roleMember.delete.mock.callCount(), 0);
  });

  it("still deletes a Domain Admins membership when another admin remains", async () => {
    const repos = roleRepos("Domain Admins", false);
    const result = (await wire(new RoleMemberController(), repos).delete("rm1", req, res)) as JsonResult;
    assert.equal(result.status, 200);
    assertCalledWith(repos.roleMember.delete, "rm1", "c1");
  });

  it("still deletes a membership in another role", async () => {
    const repos = roleRepos("Volunteers", true);
    const result = (await wire(new RoleMemberController(), repos).delete("rm1", req, res)) as JsonResult;
    assert.equal(result.status, 200);
    assert.ok(repos.roleMember.delete.mock.callCount() > 0);
  });

  it("refuses to let the only Domain Admin leave the church", async () => {
    const repos = roleRepos("Domain Admins", true);
    const result = (await wire(new RoleMemberController(), repos).deleteSelf("c1", "u1", req, res)) as JsonResult;
    assert.equal(result.status, 400);
    assertCalledWith(repos.roleMember.isSoleDomainAdmin, "c1", "u1");
    assert.equal(repos.roleMember.deleteSelf.mock.callCount(), 0);
  });

  it("refuses to delete the Domain Admins role", async () => {
    const repos = roleRepos("Domain Admins", true);
    const result = (await wire(new RoleController(), repos).delete("r1", req, res)) as JsonResult;
    assert.equal(result.status, 400);
    assert.equal(repos.roleMember.deleteForRole.mock.callCount(), 0);
    assert.equal(repos.role.delete.mock.callCount(), 0);
  });
});
