import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";
import type { AuthenticatedUser, IPermission } from "@churchapps/apihelper";
import type { Repos } from "../../repositories/index.js";
import type { BlockoutDate } from "../../models/index.js";
mock.module("../DoingBaseController.js", { exports: { DoingBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../../../shared/helpers/index.js", { exports: { Permissions: { plans: { edit: "plansEdit" } } } });

const { BlockoutDateController } = await import("../BlockoutDateController.js");

type MockRepos = Record<string, Record<string, ReturnType<typeof mock.fn>>>;
const req = (r: Partial<express.Request>) => r as express.Request;
const res = {} as express.Response;

// Permissions are mocked as plain strings, so access holds those strings.
function makeController(access: unknown[], existing: Partial<BlockoutDate>) {
  const repos: MockRepos = { blockoutDate: { load: mock.fn(async () => existing), save: mock.fn(async (b: BlockoutDate) => b) } };
  const controller = new BlockoutDateController();
  controller.repos = Object.assign({} as Repos, repos);
  controller.actionWrapper = async (_req, _res, action) => action({ churchId: "c1", personId: "p1", checkAccess: (p: IPermission) => access.includes(p) } as AuthenticatedUser);
  return { controller, repos };
}

describe("BlockoutDateController.save", () => {
  it("rejects re-pointing another person's blockout to yourself", async () => {
    const { controller, repos } = makeController([], { id: "b1", personId: "victim" });
    const result = await controller.save(req({ body: [{ id: "b1", personId: "p1" }] }), res);
    assert.deepEqual(result, { obj: {}, status: 401 });
    assert.equal(repos.blockoutDate.save.mock.callCount(), 0);
  });

  it("lets a member edit their own blockout and staff edit anyone's", async () => {
    const own = makeController([], { id: "b1", personId: "p1" });
    await own.controller.save(req({ body: [{ id: "b1", personId: "p1" }] }), res);
    assert.ok(own.repos.blockoutDate.save.mock.callCount() > 0);
    const staff = makeController(["plansEdit"], { id: "b1", personId: "victim" });
    await staff.controller.save(req({ body: [{ id: "b1", personId: "victim" }] }), res);
    assert.ok(staff.repos.blockoutDate.save.mock.callCount() > 0);
  });
});
