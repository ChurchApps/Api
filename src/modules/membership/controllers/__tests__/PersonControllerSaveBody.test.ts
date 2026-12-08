import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";
import type { Household, Person } from "../../models/index.js";
mock.module("../MembershipBaseController.js", { exports: { MembershipBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../helpers/index.js", {
  exports: {
    PersonConditionHelper: {},
    ListRuleHelper: {},
    Permissions: { people: { edit: "peopleEdit", editSelf: "peopleEditSelf", view: "peopleView" } },
    PersonHelper: { applyPendingPhoto: mock.fn() },
    UserChurchHelper: { createForPersonEmailUpdate: mock.fn() },
    Environment: {},
    AuditLogHelper: {},
    LoginRateLimiter: {},
    PublicPersonRateLimiter: {},
    PublicEmailThrottle: {},
    PublicChurchContext: {}
  }
});
mock.module("../../../../shared/helpers/TransactionalEmailHelper.js", { exports: { TransactionalEmailHelper: {} } });
mock.module("../../models/requests.js", { exports: {} });
mock.module("../../../../shared/webhooks/index.js", { exports: { WebhookDispatcher: { emit: mock.fn() } } });
mock.module("@churchapps/apihelper", { exports: { ArrayHelper: { getIds: (): string[] => [], getUnique: (a: unknown[]) => a }, FileStorageHelper: { store: mock.fn() } } });

const { PersonController } = await import("../PersonController.js");

const res = {} as express.Response;

function setup() {
  const repos = {
    person: {
      // PersonRepo.save sets name.display before writing, so a person without a name throws there.
      save: mock.fn(async (p: Person) => { p.name.display = [p.name.first, p.name.last].filter(Boolean).join(" "); p.id ||= "p9"; return p; }),
      convertAllToModelWithPermissions: (_c: string, arr: Person[]) => arr
    },
    household: { save: mock.fn(async (h: Household) => { h.id = "h1"; return h; }) }
  };
  const au = { churchId: "c1", personId: "p1", checkAccess: () => true };
  const controller = new PersonController();
  Object.assign(controller, {
    repos,
    actionWrapper: (_req: express.Request, _res: express.Response, action: (user: typeof au) => Promise<unknown>) => action(au),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return { controller, repos };
}

// Production: one 500 "Cannot read properties of undefined (reading 'first')" at PersonRepo.save on POST /membership/people.
describe("PersonController POST / body shape", () => {
  for (const [name, body] of [
    ["a person without a name", [{ contactInfo: {} }]],
    ["a person whose name is not an object", [{ name: "Sample" }]],
    ["one good person and one without a name", [{ name: { first: "Sample", last: "Member" } }, { id: "p2" }]],
    ["an object instead of a list", { name: { first: "Sample" } }]
  ] as [string, unknown][]) {
    it(`answers 400 for ${name} without saving anything`, async () => {
      const { controller, repos } = setup();
      const result = (await controller.save({ body } as express.Request, res)) as { status: number };
      assert.equal(result.status, 400);
      assert.equal(repos.person.save.mock.callCount(), 0);
      assert.equal(repos.household.save.mock.callCount(), 0);
    });
  }

  it("still saves a named person", async () => {
    const { controller, repos } = setup();
    const result = (await controller.save({ body: [{ name: { first: "Sample", last: "Member" } }] } as express.Request, res)) as Person[];
    assert.equal(repos.person.save.mock.callCount(), 1);
    assert.equal(result[0].name.display, "Sample Member");
  });
});

// Household edits only reach another member's record through a staff-approved directoryUpdate task.
describe("PersonController POST / for someone else without People edit", () => {
  it("401s a member saving a household child's record directly", async () => {
    const { controller, repos } = setup();
    Object.assign(controller, {
      actionWrapper: (_req: express.Request, _res: express.Response, action: (user: unknown) => Promise<unknown>) =>
        action({ churchId: "c1", personId: "p1", checkAccess: (perm: string) => perm === "peopleEditSelf" })
    });
    const result = await controller.save({ body: [{ id: "pChild", name: { first: "Child", last: "Member" } }] } as express.Request, res);
    assert.deepEqual(result, { obj: {}, status: 401 });
    assert.equal(repos.person.save.mock.callCount(), 0);
  });
});
