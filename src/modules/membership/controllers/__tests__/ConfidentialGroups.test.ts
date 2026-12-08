import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";
import { assertCalledWithMatching, assertObjectContains } from "../../../../__tests__/assertHelpers.js";
import type { Group, GroupMember } from "../../models/index.js";

type AnyMock = ReturnType<typeof mock.fn>;

mock.module("../MembershipBaseController.js", { exports: { MembershipBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../helpers/index.js", {
  exports: {
    Permissions: { groupMembers: { view: "gmView", edit: "gmEdit" }, groups: { edit: "groupsEdit" }, plans: { edit: "plansEdit" }, attendance: { view: "attView", edit: "attEdit" } },
    UserChurchHelper: { createForGroupMember: mock.fn() }
  }
});
mock.module("../../models/requests.js", { exports: {} });
mock.module("../../../../shared/webhooks/index.js", { exports: { WebhookDispatcher: { emit: mock.fn() } } });
mock.module("@churchapps/apihelper", { exports: { ArrayHelper: { getAll: (): unknown[] => [], getIds: (): string[] => [] }, SlugHelper: { slugifyString: (s: string) => s } } });
mock.module("../../../../shared/infrastructure/KyselyPool.js", { exports: { KyselyPool: { getDb: mock.fn() } } });

const { GroupMemberController } = await import("../GroupMemberController.js");
const { GroupController } = await import("../GroupController.js");

interface ControllerOpts {
  group?: Group;
  members?: GroupMember[];
  personId?: string;
  groupIds?: string[];
  leaderGroupIds?: string[];
  access?: string[];
}

interface FakeUser {
  churchId: string;
  personId: string;
  groupIds?: string[];
  leaderGroupIds?: string[];
  checkAccess: (perm: string) => boolean;
}

type ConvertAll = (_c: string, r: GroupMember[]) => GroupMember[];

interface GmRepos {
  group: { load: AnyMock };
  groupMember: {
    loadForGroup: AnyMock;
    loadPublicForGroup: AnyMock;
    loadLeadersForGroup: AnyMock;
    convertAllToBasicModel: ConvertAll;
    convertAllToPublicModel: ConvertAll;
    convertAllToModel: ConvertAll;
    loadForPerson?: AnyMock;
    save?: AnyMock;
    convertToModel?: (_c: string, m: GroupMember) => GroupMember;
  };
  groupMemberHistory?: { log: AnyMock };
}

interface JsonOut { obj: { redirect?: string }; status: number }

const req = {} as express.Request;
const res = {} as express.Response;

function gmController(opts: ControllerOpts = {}) {
  const repos: GmRepos = {
    group: { load: mock.fn(async () => opts.group) },
    groupMember: {
      loadForGroup: mock.fn(async () => opts.members ?? []),
      loadPublicForGroup: mock.fn(async () => opts.members ?? []),
      loadLeadersForGroup: mock.fn(async () => opts.members ?? []),
      convertAllToBasicModel: (_c: string, r: GroupMember[]) => r,
      convertAllToPublicModel: (_c: string, r: GroupMember[]) => r,
      convertAllToModel: (_c: string, r: GroupMember[]) => r
    }
  };
  const au: FakeUser = { churchId: "c1", personId: opts.personId ?? "p1", groupIds: opts.groupIds ?? [], leaderGroupIds: opts.leaderGroupIds ?? [], checkAccess: (perm: string) => (opts.access ?? []).includes(perm) };
  const controller = new GroupMemberController();
  Object.assign(controller, {
    repos,
    actionWrapper: (_req: express.Request, _res: express.Response, action: (user: FakeUser) => Promise<unknown>) => action(au),
    actionWrapperAnon: (_req: express.Request, _res: express.Response, action: () => Promise<unknown>) => action(),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return { controller, repos };
}

function grpController(opts: ControllerOpts = {}) {
  const repos = {
    group: {
      load: mock.fn(async () => opts.group),
      convertToModel: (_c: string, g: Group) => g
    }
  };
  const controller = new GroupController();
  Object.assign(controller, {
    repos,
    actionWrapperAnon: (_req: express.Request, _res: express.Response, action: () => Promise<unknown>) => action(),
    actionWrapper: (_req: express.Request, _res: express.Response, action: (user: FakeUser) => Promise<unknown>) => action({ churchId: "c1", personId: "p1", checkAccess: () => true }),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return { controller, repos };
}

describe("Confidential group roster gating (getbasic)", () => {
  it("blocks a non-member non-staff caller (401)", async () => {
    const { controller, repos } = gmController({ group: { id: "g1", confidential: true }, groupIds: ["other"] });
    const result = (await controller.getbasic("g1", req, res)) as JsonOut;
    assert.equal(result.status, 401);
    assert.equal(repos.groupMember.loadForGroup.mock.callCount(), 0);
  });

  it("allows a member of the confidential group", async () => {
    const { controller, repos } = gmController({ group: { id: "g1", confidential: true }, groupIds: ["g1"], members: [{ personId: "p2" }] });
    const result = (await controller.getbasic("g1", req, res)) as JsonOut;
    assert.ok(repos.groupMember.loadForGroup.mock.callCount() > 0);
    assert.deepEqual(result, [{ personId: "p2" }]);
  });

  it("allows staff with groupMembers.view", async () => {
    const { controller, repos } = gmController({ group: { id: "g1", confidential: true }, access: ["gmView"] });
    await controller.getbasic("g1", req, res);
    assert.ok(repos.groupMember.loadForGroup.mock.callCount() > 0);
  });

  it("leaves non-confidential rosters open to any authed user", async () => {
    const { controller, repos } = gmController({ group: { id: "g1", confidential: false }, groupIds: ["other"] });
    await controller.getbasic("g1", req, res);
    assert.ok(repos.groupMember.loadForGroup.mock.callCount() > 0);
  });
});

describe("Confidential group excluded from anon roster endpoints", () => {
  it("getPublicMembers returns empty for a confidential group", async () => {
    const { controller, repos } = gmController({ group: { id: "g1", confidential: true }, members: [{ personId: "p2" }] });
    const result = await controller.getPublicMembers("c1", "g1", req, res);
    assert.deepEqual(result, []);
    assert.equal(repos.groupMember.loadPublicForGroup.mock.callCount(), 0);
  });

  it("getPublicLeaders returns empty for a confidential group", async () => {
    const { controller } = gmController({ group: { id: "g1", confidential: true }, members: [{ personId: "p2" }] });
    const result = await controller.getPublicLeaders("c1", "g1", req, res);
    assert.deepEqual(result, []);
  });
});

describe("Confidential group excluded from public finder / by-id", () => {
  it("getPublic (anon by id) 404s a confidential group", async () => {
    const { controller } = grpController({ group: { id: "g1", confidential: true } });
    const result = (await controller.getPublic("c1", "g1", req, res)) as JsonOut;
    assert.equal(result.status, 404);
  });

  it("getPublic still returns a normal group", async () => {
    const { controller } = grpController({ group: { id: "g1", confidential: false, name: "Youth" } });
    const result = (await controller.getPublic("c1", "g1", req, res)) as JsonOut;
    assertObjectContains(result, { id: "g1", name: "Youth" });
  });

  it("authed by-id get still returns a confidential group for staff", async () => {
    const { controller } = grpController({ group: { id: "g1", confidential: true, name: "Care" } });
    const result = await controller.get("g1", req, res);
    assertObjectContains(result, { id: "g1", name: "Care" });
  });
});

describe("Self-join (/groupmembers/self)", () => {
  function joinController(group: Group, noPerson = false) {
    const { controller, repos } = gmController({ group });
    repos.groupMember.loadForPerson = mock.fn(async (): Promise<GroupMember[]> => []);
    repos.groupMember.save = mock.fn(async (m: GroupMember) => ({ ...m, id: "gm1" }));
    repos.groupMember.convertToModel = (_c: string, m: GroupMember) => m;
    repos.groupMemberHistory = { log: mock.fn() };
    if (noPerson) Object.assign(controller, { actionWrapper: (_req: express.Request, _res: express.Response, action: (user: FakeUser) => Promise<unknown>) => action({ churchId: "c1", personId: "", checkAccess: () => false }) });
    return { controller, repos };
  }

  it("refuses to self-join an open confidential group", async () => {
    const { controller, repos } = joinController({ id: "g1", confidential: true, joinPolicy: "open" });
    const result = (await controller.joinSelf({ body: { groupId: "g1" } } as express.Request, res)) as JsonOut;
    assert.equal(result.status, 403);
    assert.equal(repos.groupMember.save.mock.callCount(), 0);
  });

  it("refuses a confidential group with no joinPolicy set", async () => {
    const { controller, repos } = joinController({ id: "g1", confidential: true });
    const result = (await controller.joinSelf({ body: { groupId: "g1" } } as express.Request, res)) as JsonOut;
    assert.equal(result.status, 403);
    assert.equal(repos.groupMember.save.mock.callCount(), 0);
  });

  it("routes a confidential request-policy group to the request flow", async () => {
    const { controller } = joinController({ id: "g1", confidential: true, joinPolicy: "request" });
    const result = (await controller.joinSelf({ body: { groupId: "g1" } } as express.Request, res)) as JsonOut;
    assert.equal(result.status, 409);
    assert.equal(result.obj.redirect, "request");
  });

  it("still lets a member join an ordinary open group", async () => {
    const { controller, repos } = joinController({ id: "g1", joinPolicy: "open" });
    await controller.joinSelf({ body: { groupId: "g1" } } as express.Request, res);
    assertCalledWithMatching(repos.groupMember.save, { groupId: "g1", personId: "p1" });
  });

  it("refuses a caller with no person record", async () => {
    const { controller, repos } = joinController({ id: "g1", joinPolicy: "open" }, true);
    const result = (await controller.joinSelf({ body: { groupId: "g1" } } as express.Request, res)) as JsonOut;
    assert.equal(result.status, 401);
    assert.equal(repos.groupMember.save.mock.callCount(), 0);
  });
});
