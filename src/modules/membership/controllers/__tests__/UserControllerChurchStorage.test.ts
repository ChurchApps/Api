import "reflect-metadata";
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { test, mock } from "node:test";
import type express from "express";
import type { LoginUserChurch, User, UserChurch } from "../../models/index.js";

const existing = "MYSQL000001";
const unavailable = "SQLITE00001";
const healthy = "SQLITE00002";
const assigned = new Set([unavailable, healthy]);
const current = new AsyncLocalStorage<{ church: string; sqlite: boolean }>();
let failingChurch: string | undefined = unavailable;
let failureAt: "person" | "logo" = "person";
const logLogin = mock.fn(async () => {});
const store = {
  sqliteDirectory: false,
  assigned: async (id: string) => assigned.has(id),
  current: () => current.getStore(),
  run: <T>(id: string, fn: () => Promise<T>) => current.run({ church: id, sqlite: assigned.has(id) }, fn)
};

type Chain = { (...args: unknown[]): Chain; [key: string]: Chain };
const chain: Chain = new Proxy(function () {} as Chain, { get: () => chain, apply: () => chain });
mock.module("express-validator", { exports: { body: () => chain, oneOf: () => chain, validationResult: () => ({ isEmpty: () => true }) } });
mock.module("../MembershipBaseController.js", {
  exports: {
    MembershipBaseController: class {
      json(data: unknown, status: number) { return { data, status }; }
      async actionWrapperAnon(_req: unknown, _res: unknown, fn: () => Promise<unknown>) { return fn(); }
    }
  }
});
mock.module("../../../../shared/infrastructure/demo/ChurchStore.js", { exports: { demoStore: () => store, withIronwoodLogin: (_user: string, run: () => unknown) => run() } });
mock.module("../../auth/index.js", { exports: { AuthenticatedUser: { login: async (churches: LoginUserChurch[], user: User) => ({ user, userChurches: churches }) } } });
mock.module("../../../../shared/helpers/TransactionalEmailHelper.js", { exports: { TransactionalEmailHelper: {} } });
mock.module("../../models/index.js", { exports: {} });

const links: UserChurch[] = [];
const userChurch = {
  async save(link: UserChurch) {
    links.push(link);
    return link;
  },
  async loadByUserId(userId: string, churchId: string) {
    return links.find((link) => link.userId === userId && link.churchId === churchId);
  }
};
mock.module("../../repositories/index.js", { exports: {} });
mock.module("../../db/index.js", { exports: { getDb: () => ({}) } });
mock.module("../../../../shared/infrastructure/index.js", { exports: { RepoManager: { getRepos: async () => ({ userChurch }) } } });

const actualKysely = await import("kysely");
mock.module("kysely", {
  exports: {
    ...actualKysely,
    sql: (parts: TemplateStringsArray) => ({
      execute: async () => {
        const query = parts.join("?");
        if (query.includes("FROM demoChurchStorage")) { return { rows: [...assigned].map((churchId) => ({ churchId, eligible: !links.some((link) => link.churchId === churchId) })) }; }
        if (query.includes("INNER JOIN churches")) {
          assert.equal(store.current()?.church, "");
          const rows = [{ churchId: existing, personId: "legacy" }, { churchId: unavailable, personId: "stale" }];
          return { rows: rows.filter(({ churchId }) => !links.some((link) => link.churchId === churchId)) };
        }
        const churchId = store.current()?.church;
        assert(churchId && store.current()?.sqlite);
        if (churchId === failingChurch) throw new Error("Worker unavailable");
        return { rows: [{ churchId, personId: "sqlite-" + churchId }] };
      }
    })
  }
});

const { UserChurchHelper } = await import("../../helpers/UserChurchHelper.js");
mock.module("../../helpers/index.js", {
  exports: {
    UserChurchHelper,
    UserHelper: { replaceDomainAdminPermissions: async () => {}, addAllReportingPermissions: () => {} },
    UniqueIdHelper: { secret: () => "generated-password" },
    Environment: { isMailConfigured: false },
    Permissions: {},
    AuditLogHelper: { logLogin },
    MauticHelper: { trackLogin: async () => {}, registerUser: async () => {} },
    ChurchHelper: { appendLogos: async () => {} },
    AuthGuidHelper: { mint: () => ({ raw: "raw-guid", stored: "stored-guid" }) },
    LoginRateLimiter: { getClientIp: () => "127.0.0.1" },
    PublicPersonRateLimiter: { allow: async () => true }
  }
});

const { UserController } = await import("../UserController.js");
const user = { id: "user", email: "user@example.test" };

function controller() {
  const instance = new UserController();
  Object.assign(instance, {
    repos: {
      rolePermission: { loadForUser: async () => [unavailable, existing, healthy].map((id) => ({ church: { id, name: id }, person: { id: id === existing ? "legacy" : "stale" }, apis: [] })) },
      church: {
        loadForUser: async () => links.map(({ churchId, personId }) => ({
          church: { id: churchId, name: churchId },
          directoryPersonId: personId,
          person: { id: null },
          apis: []
        }))
      },
      person: {
        loadByIdsOnly: async () => [],
        loadLoginPerson: async (churchId: string, personId: string) => {
          assert.equal(store.current()?.church, churchId);
          if (failureAt === "person" && churchId === failingChurch) throw new Error("Worker unavailable");
          return { person: { id: personId, membershipStatus: "Member" }, groups: [] };
        },
        searchEmail: async () => assert.fail("Selected church already had its lookup attempted")
      },
      setting: {
        loadMulipleChurches: async (_keys: string[], churchIds: string[]) => {
          if (failureAt === "logo" && churchIds.includes(failingChurch)) throw new Error("Worker unavailable");
          return [];
        }
      },
      groupMember: { loadForPeople: async () => [] },
      user: { recordLogin: async (id: string) => { assert.equal(id, user.id); }, loadByEmail: async () => null, loadCount: async () => 1, save: async (row: User) => ({ ...row, id: user.id }) },
      userChurch
    }
  });
  return instance;
}

test("login leaves MySQL and reachable SQLite churches available through worker failures", async () => {
  links.splice(0, links.length, { userId: user.id, churchId: unavailable, personId: "local-one" }, { userId: user.id, churchId: healthy, personId: "local-two" });
  for (const operation of ["person", "logo"] as const) {
    failureAt = operation;
    const result = await controller()["completeLogin"](user, "B1", "127.0.0.1", null) as {
      data: { userChurches: LoginUserChurch[]; unavailableChurchIds?: string[] }; status: number;
    };
    assert.equal(result.status, 200);
    assert.deepEqual(result.data.unavailableChurchIds, [unavailable]);
    assert.deepEqual(result.data.userChurches.map((uc) => [uc.church.id, uc.person.id]), [[existing, "legacy"], [healthy, "local-two"]]);
  }
  failingChurch = undefined;
  const result = await controller()["completeLogin"](user, "B1", "127.0.0.1", null) as {
    data: { userChurches: LoginUserChurch[]; unavailableChurchIds?: string[] };
  };
  assert.equal(result.data.unavailableChurchIds, undefined);
  assert.deepEqual(result.data.userChurches.map((uc) => uc.church.id), [unavailable, existing, healthy]);
});

test("login does not hydrate a person when shared links disagree for the same SQLite church", async () => {
  failingChurch = undefined;
  links.splice(0, links.length, { userId: user.id, churchId: healthy, personId: "local-one" }, { userId: user.id, churchId: healthy, personId: "local-two" });
  const result = await controller()["completeLogin"](user, "B1", "127.0.0.1", null) as { data: { userChurches: LoginUserChurch[] } };
  const church = result.data.userChurches.find((uc) => uc.church.id === healthy);
  assert.equal(church.person.id, "");
  assert.deepEqual(church.groups, []);
});

test("signup preserves MySQL and healthy SQLite links and reports an incomplete lookup", async () => {
  links.length = 0;
  failingChurch = unavailable;
  const req = { body: { email: user.email, firstName: "Test", lastName: "User", churchId: unavailable } } as express.Request;
  const result = await controller().register(req, {} as express.Response) as { data: { incompleteChurchLinking?: boolean }; status: number };
  assert.equal(result.status, 200);
  assert.equal(result.data.incompleteChurchLinking, true);
  assert.deepEqual(links.map((link) => link.personId), ["legacy", "sqlite-" + healthy]);
  failingChurch = undefined;
  const skipped = await UserChurchHelper.createForNewUser(user.id, user.email);
  assert.equal(skipped.size, 0);
  assert.deepEqual(links.map((link) => link.personId), ["legacy", "sqlite-" + healthy, "sqlite-" + unavailable]);
});

test("the SQLite directory sign-in waits for the church audit before returning to Lambda", async (t) => {
  const previous = failingChurch;
  t.after(() => {
    store.sqliteDirectory = false;
    failingChurch = previous;
    logLogin.mock.restore();
  });
  store.sqliteDirectory = true;
  failingChurch = undefined;
  let persisted = false;
  logLogin.mock.mockImplementationOnce(async () => {
    await new Promise(resolve => setImmediate(resolve));
    persisted = true;
  });
  await controller()["completeLogin"](user, "B1", "127.0.0.1", null);
  assert.equal(persisted, true);
});
