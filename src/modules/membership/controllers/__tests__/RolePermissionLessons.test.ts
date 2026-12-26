import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";
import type { RolePermission } from "../../models/index.js";

mock.module("../MembershipBaseController.js", { exports: { MembershipBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
const { RolePermissionController } = await import("../RolePermissionController.js");

function save(churchId: string, perms: string[], contentType: string) {
  const au = { churchId, checkAccess: (p: { contentType: string; action: string }) => perms.includes(`${p.contentType}__${p.action}`) };
  const repos = { rolePermission: { save: mock.fn(async (p: RolePermission) => p) } };
  const controller = new RolePermissionController();
  Object.assign(controller, { repos, rolesInChurch: async () => true, actionWrapper: (_req: unknown, _res: unknown, action: (user: typeof au) => unknown) => action(au) });
  const body = [{ roleId: "r1", apiName: "LessonsApi", contentType, action: "Edit" }] as unknown as RolePermission[];
  return controller.save({ body } as express.Request<{}, {}, RolePermission[]>, {} as express.Response) as Promise<{ status: number }>;
}

describe("RolePermissionController: Lessons catalogue editing", () => {
  it("cannot be granted by a church's own admins", async () => {
    assert.equal((await save("c1", ["Roles__Edit"], "Lessons")).status, 400);
  });

  it("can be granted by a server admin or from the universal church", async () => {
    assert.equal((await save("c1", ["Roles__Edit", "Server__Admin"], "Lessons")).status, 200);
    assert.equal((await save("0", ["Roles__Edit"], "Lessons")).status, 200);
  });

  it("leaves the schedule permission alone", async () => {
    assert.equal((await save("c1", ["Roles__Edit"], "Schedules")).status, 200);
  });
});
