import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";
import { assertCalledWith, assertObjectContains } from "../../../../__tests__/assertHelpers.js";
import type { Group, GroupMember } from "../../models/index.js";

type AnyMock = ReturnType<typeof mock.fn>;

mock.module("../MembershipBaseController.js", { exports: { MembershipBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../helpers/index.js", {
  exports: {
    Permissions: { groupMembers: { view: "gmView", edit: "gmEdit" }, attendance: { view: "attView", edit: "attEdit" } },
    UserChurchHelper: { createForGroupMember: mock.fn() }
  }
});
mock.module("../../models/requests.js", { exports: {} });
mock.module("../../../../shared/webhooks/index.js", { exports: { WebhookDispatcher: { emit: mock.fn() } } });
mock.module("@churchapps/apihelper", { exports: { ArrayHelper: { getAll: (): unknown[] => [], getIds: (): string[] => [] } } });

const { GroupMemberController } = await import("../GroupMemberController.js");

interface ControllerOpts {
  group?: Group;
  rows?: GroupMember[];
  personId?: string;
  groupIds?: string[];
  leaderGroupIds?: string[];
  access?: string[];
}

interface GmRepos {
  group: { load: AnyMock };
  groupMember: {
    loadForGroup: AnyMock;
    loadForGroups: AnyMock;
    loadForPerson: AnyMock;
    loadAll: AnyMock;
    convertAllToModel: (_c: string, r: GroupMember[]) => GroupMember[];
    save?: AnyMock;
  };
  groupMemberHistory?: { log: AnyMock };
}

interface JsonOut { obj: unknown; status: number }

const res = {} as express.Response;

function makeReq(r: Partial<express.Request>): express.Request {
  return r as express.Request;
}

function rosterRow(personId: string, groupId = "g1") {
  return {
    id: "gm-" + personId,
    groupId,
    personId,
    leader: false,
    person: {
      id: personId,
      name: { display: "Person " + personId },
      contactInfo: { email: personId + "@x.org", mobilePhone: "555", address1: "1 Main" },
      householdId: "h1",
      householdRole: "Head"
    }
  };
}

function gmController(opts: ControllerOpts = {}) {
  const repos: GmRepos = {
    group: { load: mock.fn(async () => opts.group ?? { id: "g1" }) },
    groupMember: {
      loadForGroup: mock.fn(async () => opts.rows ?? []),
      loadForGroups: mock.fn(async () => opts.rows ?? []),
      loadForPerson: mock.fn(async () => opts.rows ?? []),
      loadAll: mock.fn(async () => opts.rows ?? []),
      convertAllToModel: (_c: string, r: GroupMember[]) => r
    }
  };
  const au = { churchId: "c1", personId: opts.personId ?? "p1", groupIds: opts.groupIds ?? [], leaderGroupIds: opts.leaderGroupIds ?? [], checkAccess: (perm: string) => (opts.access ?? []).includes(perm) };
  const controller = new GroupMemberController();
  Object.assign(controller, {
    repos,
    actionWrapper: (_req: express.Request, _res: express.Response, action: (user: typeof au) => Promise<unknown>) => action(au),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return { controller, repos };
}

describe("GroupMemberController.getAll roster contact privacy", () => {
  it("strips contact and household fields for an ordinary member of the group", async () => {
    const { controller } = gmController({ groupIds: ["g1"], rows: [rosterRow("p2"), rosterRow("p3")] });
    const result = (await controller.getAll(makeReq({ query: { groupId: "g1" } }), res)) as GroupMember[];
    assert.equal(result.length, 2);
    result.forEach((gm) => {
      assert.notEqual(gm.person.name.display, undefined);
      assert.equal(gm.person.contactInfo, undefined);
      assert.equal(gm.person.householdId, undefined);
      assert.equal(gm.person.householdRole, undefined);
    });
  });

  it("keeps contact fields for a leader of that group", async () => {
    const { controller } = gmController({ groupIds: ["g1"], leaderGroupIds: ["g1"], rows: [rosterRow("p2")] });
    const result = (await controller.getAll(makeReq({ query: { groupId: "g1" } }), res)) as GroupMember[];
    assert.equal(result[0].person.contactInfo.email, "p2@x.org");
    assert.equal(result[0].person.householdId, "h1");
  });

  it("keeps contact fields for staff with groupMembers.view", async () => {
    const { controller } = gmController({ access: ["gmView"], rows: [rosterRow("p2")] });
    const result = (await controller.getAll(makeReq({ query: { groupId: "g1" } }), res)) as GroupMember[];
    assert.equal(result[0].person.contactInfo.email, "p2@x.org");
  });

  it("a leader of one group still gets a stripped roster for a group they only belong to", async () => {
    const { controller } = gmController({ groupIds: ["g1", "g2"], leaderGroupIds: ["g2"], rows: [rosterRow("p2", "g1")] });
    const result = (await controller.getAll(makeReq({ query: { groupId: "g1" } }), res)) as GroupMember[];
    assert.equal(result[0].person.contactInfo, undefined);
  });

  it("still blocks a caller who is neither staff nor a member of the group (401)", async () => {
    const { controller, repos } = gmController({ groupIds: ["other"] });
    const result = (await controller.getAll(makeReq({ query: { groupId: "g1" } }), res)) as JsonOut;
    assert.equal(result.status, 401);
    assert.equal(repos.groupMember.loadForGroup.mock.callCount(), 0);
  });

  // #1294: groupIds in the login token are stale for a group joined after sign-in.
  it("lets a member who joined after sign-in see the roster (live membership check)", async () => {
    const { controller, repos } = gmController({ groupIds: [], rows: [rosterRow("p2")] });
    repos.groupMember.loadForPerson = mock.fn(async () => [{ groupId: "g1", personId: "p1" }]);
    const result = (await controller.getAll(makeReq({ query: { groupId: "g1" } }), res)) as GroupMember[];
    assert.equal(result.length, 1);
    assertCalledWith(repos.groupMember.loadForPerson, "c1", "p1");
  });

  it("applies the live membership check to groupIds too", async () => {
    const { controller, repos } = gmController({ groupIds: ["g1"], rows: [rosterRow("p2", "g1"), rosterRow("p3", "g2")] });
    repos.groupMember.loadForPerson = mock.fn(async () => [{ groupId: "g1" }, { groupId: "g2" }]);
    const result = (await controller.getAll(makeReq({ query: { groupIds: "g1,g2" } }), res)) as GroupMember[];
    assert.equal(result.length, 2);
  });

  it("still blocks when the live check finds no membership either (401)", async () => {
    const { controller, repos } = gmController({ groupIds: [] });
    repos.groupMember.loadForPerson = mock.fn(async () => [{ groupId: "other" }]);
    const result = (await controller.getAll(makeReq({ query: { groupIds: "g1,other" } }), res)) as JsonOut;
    assert.equal(result.status, 401);
    assert.equal(repos.groupMember.loadForGroups.mock.callCount(), 0);
  });

  // #1308: attendance View/Edit can read a class roster without being a member.
  it("lets an attendance taker who is not a member load names, including minors, with contacts stripped", async () => {
    const child = { ...rosterRow("kid"), birthDate: "2018-03-10" };
    const adult = { ...rosterRow("adult"), birthDate: "1980-01-01" };
    const { controller, repos } = gmController({ groupIds: [], access: ["attView"] });
    repos.groupMember.loadForPerson = mock.fn(async (): Promise<GroupMember[]> => []);
    repos.groupMember.loadForGroup = mock.fn(async () => [child, adult]);
    const result = (await controller.getAll(makeReq({ query: { groupId: "g1" } }), res)) as GroupMember[];
    assertCalledWith(repos.groupMember.loadForGroup, "c1", "g1");
    assert.deepEqual(result.map((r) => r.personId).sort(), ["adult", "kid"]);
    result.forEach((gm) => {
      assert.notEqual(gm.person.name.display, undefined);
      assert.equal(gm.person.contactInfo, undefined);
      assert.equal(gm.person.householdId, undefined);
    });
  });

  it("still hides a confidential group from an attendance taker who is not a member", async () => {
    const { controller, repos } = gmController({ groupIds: [], access: ["attEdit"], group: { id: "g1", confidential: true } });
    repos.groupMember.loadForPerson = mock.fn(async (): Promise<GroupMember[]> => []);
    const result = (await controller.getAll(makeReq({ query: { groupId: "g1" } }), res)) as JsonOut;
    assert.equal(result.status, 401);
    assert.equal(repos.groupMember.loadForGroup.mock.callCount(), 0);
  });

  it("still hides known minors from an ordinary member", async () => {
    const child = { ...rosterRow("kid"), birthDate: new Date().toISOString() };
    const adult = { ...rosterRow("adult"), birthDate: "1980-01-01" };
    const { controller } = gmController({ groupIds: ["g1"], rows: [child, adult] });
    const result = (await controller.getAll(makeReq({ query: { groupId: "g1" } }), res)) as GroupMember[];
    assert.deepEqual(result.map((r) => r.personId), ["adult"]);
  });
});

describe("GroupMemberController.save body shape (#1194)", () => {
  function saveController() {
    const { controller, repos } = gmController({ access: ["gmEdit"] });
    repos.groupMember.save = mock.fn(async (gm: GroupMember) => ({ ...gm, id: "new-" + gm.personId }));
    repos.groupMemberHistory = { log: mock.fn() };
    return { controller, repos };
  }

  it("accepts a single object instead of an array", async () => {
    const { controller, repos } = saveController();
    const result = (await controller.save(makeReq({ body: { churchId: "other", groupId: "g1", personId: "p2" } }), res)) as GroupMember[];
    assert.equal(result.length, 1);
    assertObjectContains(result[0], { id: "new-p2", churchId: "c1", groupId: "g1", personId: "p2" });
    assert.equal(repos.groupMember.save.mock.callCount(), 1);
  });

  it("still accepts an array", async () => {
    const { controller } = saveController();
    const result = (await controller.save(makeReq({ body: [{ groupId: "g1", personId: "p2" }, { groupId: "g1", personId: "p3" }] }), res)) as GroupMember[];
    assert.equal(result.length, 2);
  });

  it("returns 400 when a new member is missing groupId or personId", async () => {
    const { controller, repos } = saveController();
    const result = (await controller.save(makeReq({ body: { groupId: "g1" } }), res)) as JsonOut;
    assert.equal(result.status, 400);
    assert.equal(repos.groupMember.save.mock.callCount(), 0);
  });
});
