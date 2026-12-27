import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { assertCalledWith } from "../../../../__tests__/assertHelpers.js";
import type express from "express";
import type { Group } from "../../models/index.js";

mock.module("../MembershipBaseController.js", { exports: { MembershipBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../helpers/index.js", {
  exports: {
    Permissions: { groupMembers: { view: "gmView", edit: "gmEdit" }, groups: { edit: "groupsEdit" }, plans: { edit: "plansEdit" } },
    UserChurchHelper: { createForGroupMember: mock.fn() }
  }
});
mock.module("../../models/requests.js", { exports: {} });
mock.module("../../../../shared/webhooks/index.js", { exports: { WebhookDispatcher: { emit: mock.fn() } } });
mock.module("@churchapps/apihelper", { exports: { ArrayHelper: { getAll: (): unknown[] => [], getIds: (): string[] => [] }, SlugHelper: { slugifyString: (s: string) => s.replace(/ /g, "-") } } });
mock.module("../../../../shared/infrastructure/KyselyPool.js", { exports: { KyselyPool: { getDb: mock.fn() } } });

const { GroupController } = await import("../GroupController.js");

const req = {} as express.Request;
const res = {} as express.Response;

const allGroups = [
  { id: "g1", name: "Sunday School", tags: "standard", confidential: false },
  { id: "g2", name: "Worship Team", tags: "team", confidential: false },
  { id: "g3", name: "Outreach Ministry", tags: "ministry", confidential: false },
  { id: "g4", name: "Untagged Group", tags: "", confidential: false },
  { id: "g5", name: "Confidential Standard Group", tags: "standard", confidential: true }
];

function grpController() {
  const repos = {
    group: {
      loadAll: mock.fn(async () => allGroups),
      loadByTag: mock.fn(async (_churchId: string, tag: string) => allGroups.filter((g) => (g.tags || "").indexOf(tag) > -1)),
      convertAllToModel: (_c: string, rows: typeof allGroups) => rows
    }
  };
  const controller = new GroupController();
  Object.assign(controller, {
    repos,
    actionWrapperAnon: (_req: express.Request, _res: express.Response, action: () => Promise<unknown>) => action(),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return { controller, repos };
}

describe("GroupController.getPublicList", () => {
  it("calls loadByTag with 'standard' instead of loadAll", async () => {
    const { controller, repos } = grpController();
    await controller.getPublicList("c1", req, res);
    assertCalledWith(repos.group.loadByTag, "c1", "standard");
    assert.equal(repos.group.loadAll.mock.callCount(), 0);
  });

  it("only returns standard-tagged groups, excluding team/ministry/untagged groups", async () => {
    const { controller } = grpController();
    const result = (await controller.getPublicList("c1", req, res)) as Group[];
    const ids = result.map((g) => g.id);
    assert.ok(ids.includes("g1"));
    assert.ok(!ids.includes("g2"));
    assert.ok(!ids.includes("g3"));
    assert.ok(!ids.includes("g4"));
  });

  it("still excludes confidential groups even when standard-tagged", async () => {
    const { controller } = grpController();
    const result = (await controller.getPublicList("c1", req, res)) as Group[];
    const ids = result.map((g) => g.id);
    assert.ok(!ids.includes("g5"));
  });
});

// Production log: POST /membership/groups returned 500 for a new group with no name.
describe("GroupController.save", () => {
  function saver() {
    const save = mock.fn(async (g: Group) => g);
    const controller = Object.assign(new GroupController(), {
      repos: { group: { save, convertAllToModel: (_c: string, rows: Group[]) => rows } },
      actionWrapper: (_req: unknown, _res: unknown, action: (au: unknown) => Promise<unknown>) => action({ churchId: "c1", checkAccess: () => true }),
      json: (obj: unknown, status: number) => ({ obj, status })
    });
    return { save, post: (body: unknown) => controller.save({ body } as express.Request<{}, {}, Group[]>, res) };
  }

  for (const [label, body] of [["a group with neither name nor slug", [{ name: "Choir" }, {}]], ["a body that is not a list", { name: "Choir" }]] as const) {
    it(`returns 400 and saves nothing for ${label}`, async () => {
      const { save, post } = saver();
      assert.equal((await post(body) as { status: number }).status, 400);
      assert.equal(save.mock.callCount(), 0);
    });
  }

  it("still saves a named group, and an update that only sends its slug", async () => {
    const { post } = saver();
    assert.deepEqual((await post([{ name: "Youth Choir" }, { id: "g1", slug: "choir" }]) as Group[]).map(g => g.slug), ["Youth-Choir", "choir"]);
  });
});
