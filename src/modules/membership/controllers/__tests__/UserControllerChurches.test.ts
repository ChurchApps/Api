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
const viewAndEditSelf: Api = {
  keyName: "MembershipApi",
  permissions: [
    { contentType: "People", contentId: "", action: "Edit Self" },
    { contentType: "People", contentId: "", action: "View" }
  ]
};
const givingView: Api = { keyName: "GivingApi", permissions: [{ contentType: "Donations", contentId: "", action: "View" }] };

interface PersonStub { id: string; membershipStatus?: string; removed?: boolean }
interface SettingStub { churchId: string; keyName: string; value: string }

function controllerFor(
  roleChurches: LoginUserChurch[],
  memberChurches: LoginUserChurch[],
  everyone: Record<string, Api[]>,
  people: PersonStub[] = [{ id: "p1", membershipStatus: "Member", removed: false }],
  settings: SettingStub[] = []
) {
  const repos = {
    rolePermission: {
      loadForUser: mock.fn(async () => roleChurches),
      loadEveryoneApis: mock.fn(async () => everyone)
    },
    church: { loadForUser: mock.fn(async () => memberChurches) },
    person: { loadByIdsOnly: mock.fn(async () => people) },
    groupMember: { loadForPeople: mock.fn(async () => []) },
    setting: { loadMulipleChurches: mock.fn(async () => settings) }
  };
  const controller = new UserController();
  Object.assign(controller, { repos });
  return { controller, repos };
}

describe("UserController.getUserChurches Everyone permissions", () => {
  it("gives an active member who is in no role the church's Everyone permissions", async () => {
    const { controller } = controllerFor([], [{ church: { id: "c1", name: "Grace" }, person: { id: "p1" }, apis: [] }], { c1: [editSelf] });
    const churches = await controller["getUserChurches"]("u1");
    assert.equal(churches.length, 1);
    assert.deepEqual(churches[0].apis, [editSelf]);
  });

  it("merges Everyone permissions additively onto a member who holds a narrow role (e.g. volunteer Tasks View)", async () => {
    const roleApis: Api[] = [{ keyName: "DoingApi", permissions: [{ contentType: "Tasks", contentId: "", action: "View" }] }];
    const { controller } = controllerFor(
      [{ church: { id: "c1" }, person: { id: "p1" }, apis: roleApis }] as LoginUserChurch[],
      [{ church: { id: "c1" }, person: { id: "p1" }, apis: [] }] as LoginUserChurch[],
      { c1: [editSelf] }
    );
    const churches = await controller["getUserChurches"]("u1");
    assert.deepEqual(churches[0].apis, [
      { keyName: "DoingApi", permissions: [{ contentType: "Tasks", contentId: "", action: "View" }] },
      editSelf
    ]);
  });

  it("deduplicates permissions when a role already grants one of the Everyone permissions", async () => {
    const roleApis: Api[] = [{ keyName: "MembershipApi", permissions: [{ contentType: "People", contentId: "", action: "Edit Self" }, { contentType: "People", contentId: "", action: "Edit" }] }];
    const { controller } = controllerFor(
      [{ church: { id: "c1" }, person: { id: "p1" }, apis: roleApis }] as LoginUserChurch[],
      [],
      { c1: [editSelf] }
    );
    const churches = await controller["getUserChurches"]("u1");
    assert.equal(churches[0].apis[0].permissions.length, 2);
  });

  it("caps a Guest at People > Edit Self even when the church gave Everyone People > View or Giving permissions", async () => {
    const { controller } = controllerFor(
      [],
      [{ church: { id: "c1", name: "Grace" }, person: { id: "p1" }, apis: [] }],
      { c1: [viewAndEditSelf, givingView] },
      [{ id: "p1", membershipStatus: "Guest", removed: false }]
    );
    const churches = await controller["getUserChurches"]("u1");
    assert.deepEqual(churches[0].apis, [editSelf]);
  });

  it("denies all Everyone permissions when the person is removed, missing, Inactive, or Deceased", async () => {
    for (const p of [
      { id: "p1", membershipStatus: "Member", removed: true },
      { id: "p1", membershipStatus: "Inactive", removed: false },
      { id: "p1", membershipStatus: "Deceased", removed: false }
    ]) {
      const { controller, repos } = controllerFor(
        [],
        [{ church: { id: "c1", name: "Grace" }, person: { id: "p1" }, apis: [] }],
        { c1: [viewAndEditSelf] },
        [p]
      );
      const churches = await controller["getUserChurches"]("u1");
      assert.deepEqual(churches[0].apis, [], `status=${p.membershipStatus} removed=${p.removed}`);
      assert.equal(repos.rolePermission.loadEveryoneApis.mock.callCount(), 0);
    }

    const noPerson = controllerFor([], [{ church: { id: "c1", name: "Grace" }, person: { id: "" }, apis: [] }], { c1: [viewAndEditSelf] }, []);
    const churches = await noPerson.controller["getUserChurches"]("u1");
    assert.deepEqual(churches[0].apis, []);
  });

  it("resolves custom church membership statuses (#1745) before granting Everyone permissions", async () => {
    const settings: SettingStub[] = [
      {
        churchId: "c1",
        keyName: "membershipStatuses",
        value: JSON.stringify({ custom: [{ name: "Covenant Partner", base: "Member" }, { name: "Op Shop Helper", base: "Guest" }] })
      }
    ];
    const partner = controllerFor(
      [],
      [{ church: { id: "c1", name: "Grace" }, person: { id: "p1" }, apis: [] }],
      { c1: [viewAndEditSelf] },
      [{ id: "p1", membershipStatus: "Covenant Partner", removed: false }],
      settings
    );
    assert.deepEqual((await partner.controller["getUserChurches"]("u1"))[0].apis, [viewAndEditSelf]);

    const helper = controllerFor(
      [],
      [{ church: { id: "c1", name: "Grace" }, person: { id: "p1" }, apis: [] }],
      { c1: [viewAndEditSelf] },
      [{ id: "p1", membershipStatus: "Op Shop Helper", removed: false }],
      settings
    );
    assert.deepEqual((await helper.controller["getUserChurches"]("u1"))[0].apis, [editSelf]);
  });
});
