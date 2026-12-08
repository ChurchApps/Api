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
mock.module("@churchapps/apihelper", { exports: { ArrayHelper: { getAll: (): unknown[] => [], getIds: (): string[] => [] }, SlugHelper: { slugifyString: (s: string) => s } } });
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
