import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type express from "express";
import type { SearchCondition } from "../../models/index.js";

mock.module("../MembershipBaseController.js", { exports: { MembershipBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../../../shared/helpers/TransactionalEmailHelper.js", { exports: { TransactionalEmailHelper: {} } });
mock.module("../../models/requests.js", { exports: {} });
mock.module("../../../../shared/webhooks/index.js", { exports: { WebhookDispatcher: { emit: mock.fn() } } });
mock.module("../../db/index.js", { exports: { getDb: mock.fn() } });
// The real helpers, loaded after the mocks they depend on.
const { ListRuleHelper } = await import("../../helpers/ListRuleHelper.js");
const { PersonConditionHelper } = await import("../../helpers/PersonConditionHelper.js");
mock.module("../../helpers/index.js", {
  exports: {
    PersonConditionHelper,
    ListRuleHelper,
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
const { UserChurchController } = await import("../UserChurchController.js");

interface JsonOut { obj: unknown; status: number }
const req = {} as express.Request;
const res = {} as express.Response;
const LOGINS = [{ personId: "p1", email: "donald@example.com", registrationDate: "2026-01-01" }];
const loadLoginsForChurch = mock.fn(async (_churchId: string) => LOGINS);

function wire<T extends object>(controller: T, perms: string[]): T {
  const au = { churchId: "c1", personId: "me", checkAccess: (p: string) => perms.includes(p) };
  Object.assign(controller, {
    repos: {
      person: { loadAll: async () => [{ id: "p1", lastName: "Clark" }, { id: "p2", lastName: "Clark" }], convertAllToModelWithPermissions: (_c: string, rows: { id: string }[]) => rows.map((r) => r.id) },
      userChurch: { loadLoginsForChurch }
    },
    actionWrapper: (_req: express.Request, _res: express.Response, action: (user: typeof au) => Promise<unknown>) => action(au),
    json: (obj: unknown, status: number) => ({ obj, status }),
    filterPeople: async (people: unknown[]) => people
  });
  return controller;
}

const search = (perms: string[], field: string, value: string) =>
  wire(new PersonController(), perms).advancedSearch({ body: [{ field, operator: "equals", value }] } as express.Request<{}, {}, SearchCondition[]>, res);

describe("people with a login", () => {
  beforeEach(() => loadLoginsForChurch.mock.resetCalls());

  it("filters advancedSearch by hasLogin", async () => {
    assert.deepEqual(await search(["peopleView"], "hasLogin", "true"), ["p1"]);
    assert.deepEqual(await search(["peopleView"], "hasLogin", "false"), ["p2"]);
    assert.equal(loadLoginsForChurch.mock.calls.every((c) => c.arguments[0] === "c1"), true);
  });

  it("refuses the hasLogin search to People Edit without People View", async () => {
    assert.equal(((await search(["peopleEdit"], "hasLogin", "true")) as JsonOut).status, 403);
    assert.equal(loadLoginsForChurch.mock.callCount(), 0);
  });

  it("does not load logins for other searches", async () => {
    assert.deepEqual(await search(["peopleView"], "lastName", "Clark"), ["p1", "p2"]);
    assert.equal(loadLoginsForChurch.mock.callCount(), 0);
  });

  it("lists the church's logins for People View only", async () => {
    assert.equal(((await wire(new UserChurchController(), ["peopleEdit"]).getLogins(req, res)) as JsonOut).status, 401);
    assert.equal(loadLoginsForChurch.mock.callCount(), 0);
    assert.deepEqual(await wire(new UserChurchController(), ["peopleView"]).getLogins(req, res), LOGINS);
    assert.deepEqual(loadLoginsForChurch.mock.calls[0].arguments, ["c1"]);
  });
});
