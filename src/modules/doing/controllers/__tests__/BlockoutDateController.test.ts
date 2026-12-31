import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type { interfaces } from "inversify-express-utils";
import type express from "express";
import type { AuthenticatedUser, IPermission } from "@churchapps/apihelper";
import type { Repos } from "../../repositories/index.js";
import type { BlockoutDate } from "../../models/index.js";
const loadActFor = mock.fn(async (): Promise<{ id: string; name: string }[]> => [{ id: "kid", name: "Emma" }]);
mock.module("../../../../shared/modules/MembershipModuleGateway.js", { exports: { getMembershipModuleGateway: () => ({ loadActFor }) } });
const session = { user: { details: { tokenType: "session" } } } as unknown as interfaces.HttpContext;
const oauth = { user: { details: { tokenType: "oauth" } } } as unknown as interfaces.HttpContext;
mock.module("../DoingBaseController.js", { exports: { DoingBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../../../shared/helpers/index.js", { exports: { Permissions: { plans: { edit: "plansEdit" } } } });

const { BlockoutDateController } = await import("../BlockoutDateController.js");

type MockRepos = Record<string, Record<string, ReturnType<typeof mock.fn>>>;
const req = (r: Partial<express.Request>) => r as express.Request;
const res = {} as express.Response;

// Permissions are mocked as plain strings, so access holds those strings.
function makeController(access: unknown[], existing: Partial<BlockoutDate>, context = session) {
  const repos: MockRepos = { blockoutDate: { load: mock.fn(async () => existing), loadForPerson: mock.fn(async () => []), delete: mock.fn(), save: mock.fn(async (b: BlockoutDate) => b) } };
  const controller = new BlockoutDateController();
  Object.assign(controller, { httpContext: context });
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

describe("BlockoutDateController for a parent", () => {
  const denied = { obj: {}, status: 401 };

  it("reads, adds and deletes a child's dates", async () => {
    const { controller, repos } = makeController([], { id: "b1", personId: "kid" });
    await controller.getMy(req({ query: { personId: "kid" } }), res);
    assert.deepEqual(repos.blockoutDate.loadForPerson.mock.calls[0].arguments, ["c1", "kid"]);
    await controller.save(req({ body: [{ personId: "kid" }] }), res);
    assert.equal(repos.blockoutDate.save.mock.callCount(), 1);
    await controller.delete("b1", req({}), res);
    assert.equal(repos.blockoutDate.delete.mock.callCount(), 1);
  });

  it("refuses anyone else, a malformed id, and connected apps", async () => {
    const { controller, repos } = makeController([], { id: "b1", personId: "stranger" });
    assert.deepEqual(await controller.getMy(req({ query: { personId: "stranger" } }), res), denied);
    assert.deepEqual(await controller.getMy(req({ query: { personId: ["kid"] } }), res), denied);
    assert.deepEqual(await controller.getMy(req({ query: { personId: "" } }), res), denied);
    assert.deepEqual(await controller.delete("b1", req({}), res), denied);
    const app = makeController([], { id: "b1", personId: "kid" }, oauth);
    assert.deepEqual(await app.controller.getMy(req({ query: { personId: "kid" } }), res), denied);
    assert.equal(repos.blockoutDate.loadForPerson.mock.callCount(), 0);
  });

  it("saves nothing when one row in the batch is refused, and never moves a row between people", async () => {
    const batch = makeController([], { id: "b1", personId: "kid" });
    assert.deepEqual(await batch.controller.save(req({ body: [{ personId: "kid" }, { personId: "stranger" }] }), res), denied);
    assert.deepEqual(await batch.controller.save(req({ body: [{ id: "b1", personId: "p1" }] }), res), denied);
    assert.equal(batch.repos.blockoutDate.save.mock.callCount(), 0);
  });
});
