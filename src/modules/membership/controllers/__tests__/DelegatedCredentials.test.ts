import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";
import { ApiKeyController } from "../ApiKeyController.js";
import { ChurchController } from "../ChurchController.js";
import { OAuthController } from "../OAuthController.js";
import { UserController } from "../UserController.js";
import { UserMfaController } from "../UserMfaController.js";

type Result = { status: number; obj: { key?: string; error?: string } };
type Handler = (...args: unknown[]) => Promise<Result>;
const res = {} as express.Response;
const req = (body: object = {}) => ({ body, params: { id: "u2" }, query: {}, headers: {}, socket: {} });
const oauth = (scopes?: string[]) => ({ tokenType: "oauth", scopes });
const legacyOAuth = { churchId: "c1", permissions: [] as string[], iat: 0, exp: 7 * 24 * 60 * 60 };

function build<T extends object>(Controller: new () => T, details: object, repos: object = {}) {
  const controller = new Controller();
  Object.defineProperty(controller, "httpContext", { value: { user: { details } } });
  return Object.assign(controller, {
    repos,
    actionWrapper: (_req: unknown, _res: unknown, action: (au: object) => unknown) => action({ id: "u1", churchId: "c1", personId: "p1", email: "a@b.c", checkAccess: () => true }),
    json: (obj: object, status = 200) => ({ obj, status })
  }) as unknown as Record<string, Handler>;
}

describe("account routes with a delegated credential", () => {
  // Repos are empty: reaching any of them would throw instead of returning 403.
  const routes: [string, new () => object, string[]][] = [
    ["users", UserController, ["setDisplayName", "updateEmail", "updatePassword", "impersonate", "Delete"]],
    ["two-factor", UserMfaController, ["setup", "enable", "disable"]],
    ["oauth", OAuthController, ["authorize", "approveDevice"]],
    ["churches", ChurchController, ["select"]]
  ];
  for (const [name, Controller, methods] of routes) {
    for (const method of methods) {
      it(`refuses ${name} ${method}`, async () => {
        for (const details of [oauth([]), legacyOAuth, { tokenType: "apiKey", scopes: [] as string[] }]) {
          assert.equal((await build(Controller, details)[method](req(), res)).status, 403);
        }
      });
    }
  }

  it("refuses church impersonation and two-factor reset", async () => {
    assert.equal((await build(ChurchController, oauth([])).impersonate("c2", req(), res)).status, 403);
    assert.equal((await build(UserMfaController, oauth([])).reset("u2", req(), res)).status, 403);
  });

  it("still lets a signed-in user through", async () => {
    const repos = { userMfa: { isEnabled: async () => true } };
    assert.equal((await build(UserMfaController, { tokenType: "session" }, repos).setup(req(), res)).status, 400);
  });
});

describe("ApiKeyController", () => {
  const create = async (details: object, scopes: string[]) => {
    const save = mock.fn(async (key: object) => ({ ...key, id: "k1" }));
    const result = await build(ApiKeyController, details, { apiKey: { save } }).create(req({ name: "Key", scopes }), res);
    return { result, saved: save.mock.callCount() === 1 };
  };

  it("refuses a key broader than the caller's scopes", async () => {
    for (const type of ["oauth", "apiKey"]) {
      const caller = { tokenType: type, scopes: ["settings:write", "people:read"] };
      for (const scopes of [[], ["people:write"], ["settings:write", "donations:read"]]) {
        const { result, saved } = await create(caller, scopes);
        assert.equal(result.status, 403);
        assert.equal(saved, false);
      }
      assert.equal((await create(caller, ["people:read"])).saved, true);
    }
  });

  it("refuses an OAuth token that does not carry its scopes", async () => {
    assert.equal((await create(legacyOAuth, ["people:read"])).saved, false);
  });

  it("lets a sign-in or an unlimited key create any key", async () => {
    assert.equal((await create({ tokenType: "session" }, [])).saved, true);
    assert.equal((await create({ tokenType: "apiKey", scopes: [] }, [])).saved, true);
  });

  it("keeps a limited caller from enrolling a station", async () => {
    const controller = build(ApiKeyController, oauth(["settings:write"]));
    assert.equal((await controller.saveStation(req({ name: "Door", mode: "self" }), res)).status, 403);
  });
});
