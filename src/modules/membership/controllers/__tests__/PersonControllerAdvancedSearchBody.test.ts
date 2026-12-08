import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";
import type { Person } from "../../models/index.js";
mock.module("../MembershipBaseController.js", { exports: { MembershipBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../helpers/index.js", {
  exports: {
    PersonConditionHelper: { apply: (data: Record<string, unknown>[], conditions: { field: string; value: unknown }[]) => conditions.reduce((rows, c) => rows.filter((r) => r[c.field] === c.value), data), usesThisMonth: () => false },
    ListRuleHelper: { filterByFieldConditions: mock.fn() },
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
mock.module("../../../../shared/helpers/TransactionalEmailHelper.js", { exports: { TransactionalEmailHelper: {} } });
mock.module("../../models/requests.js", { exports: {} });
mock.module("../../../../shared/webhooks/index.js", { exports: { WebhookDispatcher: { emit: mock.fn() } } });
mock.module("@churchapps/apihelper", { exports: { ArrayHelper: { getIds: (): string[] => [], getUnique: (a: unknown[]) => a }, FileStorageHelper: { store: mock.fn() } } });

const { PersonController } = await import("../PersonController.js");

interface JsonOut { obj: unknown; status: number }

const res = {} as express.Response;

function makeReq(r: Partial<express.Request>): express.Request {
  return r as express.Request;
}

function setup() {
  const repos = {
    person: {
      loadAll: mock.fn(async () => [{ id: "p1", membershipStatus: "Member" }, { id: "p2", membershipStatus: "Visitor" }]),
      convertAllToModelWithPermissions: (_c: string, arr: Person[]) => arr
    }
  };
  const au = { churchId: "c1", personId: "p1", checkAccess: () => true };
  const controller = new PersonController();
  Object.assign(controller, {
    repos,
    actionWrapper: (_req: express.Request, _res: express.Response, action: (user: typeof au) => Promise<unknown>) => action(au),
    json: (obj: unknown, status: number) => ({ obj, status }),
    filterPeople: async (people: Person[]) => people
  });
  return { controller, repos };
}

describe("PersonController POST /advancedSearch body shape", () => {
  it("answers 400 when the body is an object instead of a list of conditions", async () => {
    const { controller, repos } = setup();
    const result = (await controller.advancedSearch(makeReq({ body: { error: "no filters" } }), res)) as JsonOut;
    assert.equal(result.status, 400);
    assert.equal(repos.person.loadAll.mock.callCount(), 0);
  });

  it("treats an empty body as no conditions", async () => {
    const { controller } = setup();
    const result = (await controller.advancedSearch(makeReq({ body: undefined }), res)) as Person[];
    assert.equal(result.length, 2);
  });

  it("still applies a list of conditions", async () => {
    const { controller } = setup();
    const result = (await controller.advancedSearch(makeReq({ body: [{ field: "membershipStatus", operator: "equals", value: "Member" }] }), res)) as Person[];
    assert.deepEqual(result.map((p) => p.id), ["p1"]);
  });
});
