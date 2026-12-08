import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";
import type { MembershipBaseController } from "../MembershipBaseController.js";
import { assertCalledWith } from "../../../../__tests__/assertHelpers.js";
mock.module("../MembershipBaseController.js", { exports: { MembershipBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../helpers/index.js", { exports: { Permissions: { roles: { view: "rView", edit: "rEdit" }, people: { edit: "pEdit" }, server: { admin: "admin" } } } });

const { RoleMemberController } = await import("../RoleMemberController.js");
const { UserChurchController } = await import("../UserChurchController.js");

type JsonResult = { obj: unknown; status: number };

const req = {} as express.Request;
const res = {} as express.Response;

function wire<T extends MembershipBaseController>(controller: T, repos: Record<string, unknown>, access: (perm: string) => boolean = () => false): T {
  const au = { id: "u1", churchId: "current", checkAccess: access };
  Object.assign(controller, {
    repos,
    actionWrapper: (_req: express.Request, _res: express.Response, action: (user: typeof au) => unknown) => action(au),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return controller;
}

describe("Removing a church from your own church list (#1270)", () => {
  it("deletes the userChurches row for the picked church, not the current one", async () => {
    const repos = { userChurch: { deleteRecord: mock.fn() } };
    const controller = wire(new UserChurchController(), repos);
    await controller.deleteRecord("u1", "other", "p-other", req, res);
    assertCalledWith(repos.userChurch.deleteRecord, "u1", "other", "p-other");
  });

  it("deletes role memberships in the picked church and leaves the current church's roles alone", async () => {
    const repos = { roleMember: { deleteSelf: mock.fn(), isSoleDomainAdmin: mock.fn(async () => false) } };
    const controller = wire(new RoleMemberController(), repos);
    await controller.deleteSelf("other", "u1", req, res);
    assertCalledWith(repos.roleMember.deleteSelf, "other", "u1");
  });

  it("keeps an admin acting on another user locked to their own church", async () => {
    const ucRepos = { userChurch: { deleteRecord: mock.fn() } };
    const rmRepos = { roleMember: { deleteSelf: mock.fn(), isSoleDomainAdmin: mock.fn(async () => false) } };
    const uc = wire(new UserChurchController(), ucRepos, () => true);
    const rm = wire(new RoleMemberController(), rmRepos, () => true);
    const r1 = (await uc.deleteRecord("u2", "other", "p2", req, res)) as JsonResult;
    const r2 = (await rm.deleteSelf("other", "u2", req, res)) as JsonResult;
    assert.equal(r1.status, 401);
    assert.equal(r2.status, 401);
    assert.equal(ucRepos.userChurch.deleteRecord.mock.callCount(), 0);
    assert.equal(rmRepos.roleMember.deleteSelf.mock.callCount(), 0);
  });

  it("still lets an admin remove another user within their own church", async () => {
    const repos = { userChurch: { deleteRecord: mock.fn() }, roleMember: { deleteSelf: mock.fn(), isSoleDomainAdmin: mock.fn(async () => false) } };
    const uc = wire(new UserChurchController(), repos, () => true);
    const rm = wire(new RoleMemberController(), repos, () => true);
    await uc.deleteRecord("u2", "current", "p2", req, res);
    await rm.deleteSelf("current", "u2", req, res);
    assertCalledWith(repos.userChurch.deleteRecord, "u2", "current", "p2");
    assertCalledWith(repos.roleMember.deleteSelf, "current", "u2");
  });
});
