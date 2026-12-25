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

describe("group health access and membership changes", () => {
  function healthController(staff: boolean) {
    const { controller } = grpController();
    const now = new Date();
    const month = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
    const loadHealthSummary = mock.fn(async (..._args: unknown[]) => [
      { groupId: "other", memberCount: 20 },
      { groupId: "g1", memberCount: 9, leaderCount: "2", femaleCount: "4", maleCount: "3", averageAge: "32.50" }
    ]);
    const loadCountsSince = mock.fn(async (..._args: unknown[]) => [
      { groupId: "other", action: "joined", count: 42 },
      { groupId: "g1", action: "left", count: "1" },
      { groupId: "g1", action: "joined", count: "3" }
    ]);
    const user = { churchId: "c1", leaderGroupIds: ["g1"], checkAccess: (permission: string) => staff && permission === "gmView" };
    Object.assign(controller, {
      actionWrapper: (_req: express.Request, _res: express.Response, action: (user: FakeUser) => Promise<unknown>) => action({ ...user, personId: "p1" }),
      repos: {
        group: { loadByTag: async () => [{ id: "empty", name: "Empty" }, { id: "g1", name: "Group" }] },
        groupMember: { loadHealthSummary, loadDemographicsForGroup: async () => ({ gender: [] as { name: string; count: number }[] }) },
        groupMemberHistory: { loadCountsSince, loadMonthlyStats: async () => [{ month, action: "joined", count: 3 }] }
      }
    });
    return { controller, loadHealthSummary, loadCountsSince, month };
  }

  it("preserves group order, defaults empty groups and computes churn from starting size", async () => {
    const { controller } = healthController(true);
    const result = await controller.healthSummary(req, res);
    assert.deepEqual(result, [
      { groupId: "empty", name: "Empty", categoryName: undefined, memberCount: 0, leaderCount: 0, averageAge: null, femaleCount: 0, maleCount: 0, joins90: 0, leaves90: 0, churnRate90: 0 },
      { groupId: "g1", name: "Group", categoryName: undefined, memberCount: 9, leaderCount: 2, averageAge: 33, femaleCount: 4, maleCount: 3, joins90: 3, leaves90: 1, churnRate90: 14.3 }
    ]);
  });

  it("limits leaders to their own group and fills missing months with zeros", async () => {
    const { controller, loadHealthSummary, loadCountsSince, month } = healthController(false);
    assert.equal((await controller.healthSummary(req, res) as JsonOut).status, 401);
    assert.equal((await controller.health("other", req, res) as JsonOut).status, 401);
    assert.equal(loadHealthSummary.mock.callCount(), 0);
    const result = await controller.health("g1", req, res) as { monthly: { month: string; joins: number; leaves: number }[] };
    assert.deepEqual(loadHealthSummary.mock.calls[0].arguments, ["c1", "g1"]);
    assert.equal(loadCountsSince.mock.calls[0].arguments[2], "g1");
    assert.equal(result.monthly.length, 12);
    assert.deepEqual(result.monthly[11], { month, joins: 3, leaves: 0 });
    assert.ok(result.monthly.slice(0, 11).every((row) => !row.joins && !row.leaves));
    assertObjectContains(result, { memberCount: 9, averageAge: 33, joins90: 3, leaves90: 1, churnRate90: 14.3, demographics: { gender: [] } });
    assert.ok(!("femaleCount" in result));
  });
});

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
