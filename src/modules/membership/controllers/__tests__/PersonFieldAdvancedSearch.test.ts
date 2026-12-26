import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type express from "express";

const filterByFieldConditions = mock.fn(async (_c: string, data: unknown[]) => data);
mock.module("../MembershipBaseController.js", { exports: { MembershipBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../../../shared/helpers/TransactionalEmailHelper.js", { exports: { TransactionalEmailHelper: {} } });
mock.module("../../models/requests.js", { exports: {} });
mock.module("../../../../shared/webhooks/index.js", { exports: { WebhookDispatcher: { emit: mock.fn() } } });
mock.module("../../db/index.js", { exports: { getDb: mock.fn() } });
mock.module("../../../../shared/modules/index.js", { exports: { getAttendanceModuleGateway: mock.fn(), getGivingModuleGateway: mock.fn() } });
mock.module("../../helpers/PersonConditionHelper.js", { exports: { PersonConditionHelper: { applyOne: mock.fn(), usesThisMonth: () => false } } });
mock.module("@churchapps/apihelper", { exports: { ArrayHelper: { getIds: (): string[] => [], getUnique: (a: unknown[]) => a }, FileStorageHelper: { store: mock.fn() } } });
// jest.requireActual: the real ListRuleHelper, loaded after the mocks it depends on.
const actual = await import("../../helpers/ListRuleHelper.js");
mock.module("../../helpers/index.js", {
  exports: {
    PersonConditionHelper: { apply: (data: unknown[]) => data, usesThisMonth: () => false },
    ListRuleHelper: { filterByFieldConditions, hiddenFields: actual.ListRuleHelper.hiddenFields.bind(actual.ListRuleHelper) },
    Permissions: { people: { edit: "peopleEdit", view: "peopleView" } },
    PersonHelper: {},
    UserChurchHelper: {},
    Environment: {},
    AuditLogHelper: {},
    LoginRateLimiter: {},
    PublicPersonRateLimiter: {},
    PublicEmailThrottle: {},
    PublicChurchContext: {}
  }
});

const { PersonController } = await import("../PersonController.js");

interface JsonOut { obj: unknown; status: number }
const res = {} as express.Response;
const FIELDS = [
  { id: "shirt", churchId: "c1", entityType: "person", keyName: "shirt", configJson: null as string | null },
  { id: "bg", churchId: "c1", entityType: "person", keyName: "bg", configJson: JSON.stringify({ permissions: { view: "MembershipApi.People.View Confidential Notes" } }) }
];

// perms: "peopleView" style strings for Permissions.*, "People__View Confidential Notes" style for field permissions.
function setup(perms: string[], directory = false) {
  const au = {
    churchId: "c1",
    personId: "p1",
    permissions: perms,
    checkAccess: (p: string | { apiName?: string; contentType: string; action: string }) => typeof p === "string" ? perms.includes(p) : perms.includes(`${p.apiName ? p.apiName + "_" : ""}${p.contentType}__${p.action}`)
  };
  const repos = {
    person: { loadAll: mock.fn(async () => [{ id: "p1" }]), convertAllToModelWithPermissions: (_c: string, arr: unknown[]) => arr },
    customField: {
      loadByIds: mock.fn(async (_c: string, ids: string[]) => FIELDS.filter((f) => ids.includes(f.id))),
      convertAllToModel: (rows: typeof FIELDS) => rows.map((r) => ({ ...r, config: r.configJson ? JSON.parse(r.configJson) : null }))
    }
  };
  const controller = new PersonController();
  Object.assign(controller, {
    repos,
    actionWrapper: (_req: express.Request, _res: express.Response, action: (user: typeof au) => Promise<unknown>) => action(au),
    json: (obj: unknown, status: number) => ({ obj, status }),
    filterPeople: async (people: unknown[]) => people,
    canViewDirectory: async () => directory
  });
  return controller;
}

const search = (c: InstanceType<typeof PersonController>, field: string) => c.advancedSearch({ body: [{ field, operator: "equals", value: "x" }] } as express.Request, res);

describe("advancedSearch on custom person fields", () => {
  beforeEach(() => filterByFieldConditions.mock.resetCalls());

  it("needs People View, not just directory access or People Edit", async () => {
    assert.equal(((await search(setup([], true), "personField_shirt")) as JsonOut).status, 401);
    assert.equal(((await search(setup(["peopleEdit"], true), "personField_shirt")) as JsonOut).status, 403);
    assert.equal(filterByFieldConditions.mock.callCount(), 0);
  });

  it("needs the field's own view permission", async () => {
    assert.equal(((await search(setup(["peopleView"]), "personField_bg")) as JsonOut).status, 403);
    assert.equal(filterByFieldConditions.mock.callCount(), 0);
    assert.deepEqual(await search(setup(["peopleView", "People__View Confidential Notes"]), "personField_bg"), [{ id: "p1" }]);
    assert.deepEqual(await search(setup(["peopleView"]), "personField_shirt"), [{ id: "p1" }]);
  });

  it("does not let directory members test standard fields either, since a match reveals hidden details", async () => {
    assert.equal(((await search(setup([], true), "mobilePhone")) as JsonOut).status, 401);
    assert.deepEqual(await search(setup(["peopleEdit"]), "membershipStatus"), [{ id: "p1" }]);
  });
});
