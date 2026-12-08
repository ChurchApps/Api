import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";
import type { AuthenticatedUser } from "@churchapps/apihelper";
import { callArgs } from "../../../../__tests__/assertHelpers.js";
import type { ClientError, Household, MemberPermission } from "../../models/index.js";

const allow = mock.fn(async () => true);
mock.module("../../../../shared/infrastructure/index.js", { exports: { BaseController: class { constructor(_m: string) {} } } });
mock.module("../../helpers/index.js", {
  exports: {
    Permissions: { forms: { admin: "formsAdmin", edit: "formsEdit" }, people: { view: "peopleView", edit: "peopleEdit" } },
    LoginRateLimiter: { getClientIp: () => "1.1.1.1" },
    PublicPersonRateLimiter: { allow }
  }
});
mock.module("../../models/index.js", { exports: {} });
mock.module("../../../../shared/webhooks/index.js", { exports: { WebhookDispatcher: { emit: mock.fn() } } });

const { MembershipBaseController } = await import("../MembershipBaseController.js");
const { MemberPermissionController } = await import("../MemberPermissionController.js");
const { HouseholdController } = await import("../HouseholdController.js");
const { ClientErrorController } = await import("../ClientErrorController.js");

interface FakeUser {
  id: string;
  churchId: string;
  personId?: string;
  // The mocked Permissions are plain strings, so String(p) is the permission name.
  checkAccess?: AuthenticatedUser["checkAccess"];
}

interface JsonOut { obj: unknown; status: number }

const req = {} as express.Request;
const res = {} as express.Response;

function auFor(perms: string[], extra: Partial<FakeUser> = {}): FakeUser {
  return { id: "u1", churchId: "c1", personId: "p1", checkAccess: (p) => perms.includes(String(p)), ...extra };
}

function wire<T>(controller: T, repos: Record<string, unknown>, au: FakeUser): T {
  Object.assign(controller, {
    repos,
    actionWrapper: (_req: express.Request, _res: express.Response, action: (user: FakeUser) => Promise<unknown>) => action(au),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return controller;
}

describe("formAccess church scoping", () => {
  function base(formInChurch: boolean, memberRow: Partial<MemberPermission> = null) {
    const repos = {
      form: {
        load: mock.fn(async () => (formInChurch ? { id: "f1", churchId: "c1" } : null)),
        loadWithMemberPermissions: mock.fn(async () => memberRow)
      }
    };
    const controller = new MembershipBaseController();
    Object.assign(controller, { repos });
    return { controller, repos };
  }

  it("denies a forms.admin for a form in another church", async () => {
    const { controller } = base(false);
    assert.equal(await controller.formAccess(auFor(["formsAdmin"]) as AuthenticatedUser, "f1"), false);
  });

  it("denies a forms.edit for a form in another church", async () => {
    const { controller } = base(false);
    assert.equal(await controller.formAccess(auFor(["formsEdit"]) as AuthenticatedUser, "f1"), false);
  });

  it("allows a forms.admin for a form in their church", async () => {
    const { controller } = base(true);
    assert.equal(await controller.formAccess(auFor(["formsAdmin"]) as AuthenticatedUser, "f1"), true);
  });

  it("still honours per-member form permissions", async () => {
    const { controller } = base(true, { contentType: "form", action: "view" });
    assert.equal(await controller.formAccess(auFor([]) as AuthenticatedUser, "f1", "view"), true);
    assert.equal(await controller.formAccess(auFor([]) as AuthenticatedUser, "f1"), false);
  });
});

describe("MemberPermissionController id handling", () => {
  it("checks access against the permission's form, not the permission id", async () => {
    const repos = { memberPermission: { load: mock.fn(async () => ({ id: "mp1", contentId: "f1" })), convertToModel: (_c: string, r: MemberPermission) => r } };
    const controller = wire(new MemberPermissionController(), repos, auFor([]));
    const formAccess = mock.fn(async () => true);
    Object.assign(controller, { formAccess });
    await controller.get("mp1", req, res);
    // expect.anything(): any value but null/undefined.
    assert.ok(callArgs(formAccess).some((a) => a.length === 3 && a[0] != null && a[1] === "f1" && a[2] === "view"));
  });

  it("does not let a plain member list another person's form permissions", async () => {
    const repos = { memberPermission: { loadFormsByPerson: mock.fn(async (): Promise<MemberPermission[]> => []), convertAllToModel: (_c: string, r: MemberPermission[]) => r } };
    const controller = wire(new MemberPermissionController(), repos, auFor([]));
    const result = (await controller.getByMember("p2", req, res)) as JsonOut;
    assert.equal(result.status, 401);
    assert.equal(repos.memberPermission.loadFormsByPerson.mock.callCount(), 0);
  });

  it("lets a member list their own form permissions", async () => {
    const repos = { memberPermission: { loadFormsByPerson: mock.fn(async (): Promise<MemberPermission[]> => []), convertAllToModel: (_c: string, r: MemberPermission[]) => r } };
    const controller = wire(new MemberPermissionController(), repos, auFor([]));
    await controller.getByMember("p1", req, res);
    assert.ok(repos.memberPermission.loadFormsByPerson.mock.callCount() > 0);
  });
});

describe("HouseholdController read permissions", () => {
  function households(perms: string[], selfHouseholdId = "h1") {
    const repos = {
      household: { load: mock.fn(async () => ({ id: "h9" })), loadAll: mock.fn(async (): Promise<Household[]> => []), convertToModel: (_c: string, r: Household) => r, convertAllToModel: (_c: string, r: Household[]) => r },
      person: { load: mock.fn(async () => ({ id: "p1", householdId: selfHouseholdId })) }
    };
    return { controller: wire(new HouseholdController(), repos, auFor(perms)), repos };
  }

  it("blocks a plain member from listing every household", async () => {
    const { controller, repos } = households([]);
    const result = (await controller.getAll(req, res)) as JsonOut;
    assert.equal(result.status, 401);
    assert.equal(repos.household.loadAll.mock.callCount(), 0);
  });

  it("blocks a plain member from reading someone else's household", async () => {
    const { controller, repos } = households([]);
    const result = (await controller.get("h9", req, res)) as JsonOut;
    assert.equal(result.status, 401);
    assert.equal(repos.household.load.mock.callCount(), 0);
  });

  it("lets a member read their own household", async () => {
    const { controller, repos } = households([], "h9");
    await controller.get("h9", req, res);
    assert.ok(repos.household.load.mock.callCount() > 0);
  });

  it("lets people.view staff read any household", async () => {
    const { controller, repos } = households(["peopleView"]);
    await controller.get("h9", req, res);
    assert.ok(repos.household.load.mock.callCount() > 0);
  });
});

describe("ClientErrorController anonymous writes", () => {
  function clientErrors(au: FakeUser) {
    const repos = { clientError: { save: mock.fn(async (e: ClientError) => e), convertAllToModel: (_c: string, r: ClientError[]) => r } };
    return { controller: wire(new ClientErrorController(), repos, au), repos };
  }

  it("rate-limits anonymous callers", async () => {
    allow.mock.mockImplementationOnce(async () => false);
    const { controller, repos } = clientErrors({ id: "", churchId: "" });
    const result = (await controller.save({ body: [{ message: "x" }], headers: {} } as express.Request, res)) as JsonOut;
    assert.equal(result.status, 429);
    assert.equal(repos.clientError.save.mock.callCount(), 0);
  });

  it("caps the batch size", async () => {
    const { controller, repos } = clientErrors({ id: "u1", churchId: "c1" });
    await controller.save({ body: Array.from({ length: 50 }, () => ({ message: "x" })), headers: {} } as express.Request, res);
    assert.equal(repos.clientError.save.mock.callCount(), 20);
  });
});
