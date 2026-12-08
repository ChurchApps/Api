import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type { Api, LoginUserChurch } from "../../models/index.js";

// Stands in for any express-validator chain: every property and call returns the chain again.
type Chain = { (...args: unknown[]): Chain; [key: string]: Chain };
const chain: Chain = new Proxy(function () {} as Chain, { get: () => chain, apply: () => chain });

mock.module("../MembershipBaseController.js", { exports: { MembershipBaseController: class {} } });
mock.module("express-validator", { exports: { body: () => chain, oneOf: () => chain, validationResult: mock.fn(() => ({ isEmpty: () => true, array: () => [] })) } });
mock.module("bcryptjs", { exports: { default: { compareSync: mock.fn(), hashSync: mock.fn() } } });
mock.module("../../auth/index.js", { exports: { AuthenticatedUser: { login: mock.fn(), loadUserByJwt: mock.fn() } } });
mock.module("../../helpers/index.js", {
  exports: {
    UserHelper: { replaceDomainAdminPermissions: mock.fn(), addAllReportingPermissions: mock.fn() },
    UserChurchHelper: {},
    UniqueIdHelper: { shortId: () => "tmp" },
    Environment: { currentEnvironment: "test" },
    Permissions: {},
    AuditLogHelper: {},
    MauticHelper: {},
    ChurchHelper: {},
    AuthGuidHelper: {},
    LoginRateLimiter: {},
    PublicPersonRateLimiter: {}
  }
});
mock.module("../../models/index.js", { exports: {} });
mock.module("../../../../shared/helpers/TransactionalEmailHelper.js", { exports: { TransactionalEmailHelper: {} } });
mock.module("@churchapps/apihelper", {
  exports: {
    EncryptionHelper: {},
    ArrayHelper: {
      getOne: (arr: Record<string, unknown>[], k: string, v: unknown) => (arr || []).find((x) => k.split(".").reduce<unknown>((o, p) => (o as Record<string, unknown>)?.[p], x) === v) || null,
      getAll: (arr: Record<string, unknown>[], k: string, v: unknown) => (arr || []).filter((x) => x[k] === v)
    }
  }
});

const { UserController } = await import("../UserController.js");

const editSelf: Api = { keyName: "MembershipApi", permissions: [{ contentType: "People", contentId: "", action: "Edit Self" }] };

function controllerFor(roleChurches: LoginUserChurch[], memberChurches: LoginUserChurch[], everyone: Record<string, Api[]>) {
  const repos = {
    rolePermission: {
      loadForUser: mock.fn(async () => roleChurches),
      loadEveryoneApis: mock.fn(async () => everyone)
    },
    church: { loadForUser: mock.fn(async () => memberChurches) },
    person: { loadByIdsOnly: mock.fn(async () => []) },
    groupMember: { loadForPeople: mock.fn(async () => []) }
  };
  const controller = new UserController();
  Object.assign(controller, { repos });
  return { controller, repos };
}

describe("UserController.getUserChurches Everyone permissions", () => {
  it("gives a member who is in no role the church's Everyone permissions", async () => {
    const { controller } = controllerFor([], [{ church: { id: "c1", name: "Grace" }, person: { id: "p1" }, apis: [] }], { c1: [editSelf] });
    const churches = await controller["getUserChurches"]("u1");
    assert.equal(churches.length, 1);
    assert.deepEqual(churches[0].apis, [editSelf]);
  });

  it("leaves role-based permissions alone for churches the user has a role in", async () => {
    const roleApis: Api[] = [{ keyName: "MembershipApi", permissions: [{ contentType: "People", contentId: "", action: "Edit" }] }];
    const { controller, repos } = controllerFor(
      [{ church: { id: "c1" }, person: { id: "p1" }, apis: roleApis }] as LoginUserChurch[],
      [{ church: { id: "c1" }, person: { id: "p1" }, apis: [] }] as LoginUserChurch[],
      {}
    );
    const churches = await controller["getUserChurches"]("u1");
    assert.equal(churches[0].apis, roleApis);
    assert.equal(repos.rolePermission.loadEveryoneApis.mock.callCount(), 0);
  });
});
