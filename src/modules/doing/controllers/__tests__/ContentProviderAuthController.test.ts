import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";
import type { AuthenticatedUser, IPermission } from "@churchapps/apihelper";
import type { Repos } from "../../repositories/index.js";
import type { ContentProviderAuth } from "../../models/index.js";

mock.module("../DoingBaseController.js", { exports: { DoingBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../../../shared/helpers/index.js", { exports: { Permissions: { plans: { edit: "plansEdit" } } } });
// Stubs for the other names the loaded files import (Jest left them undefined).
mock.module("@churchapps/content-providers", { exports: { getProvider: mock.fn(), getProviderConfig: mock.fn(), TokenHelper: class {}, DEFAULT_MANIFEST_INDEX_URL: undefined, fetchProviderConfig: undefined, navigateToPath: undefined, setProviderSecret: undefined } });

const { ContentProviderAuthController } = await import("../ContentProviderAuthController.js");

const req = (r: Partial<express.Request>) => r as express.Request;
const res = {} as express.Response;

describe("ContentProviderAuthController responses", () => {
  it("never return refresh tokens", async () => {
    const row = { id: "a1", accessToken: "at", refreshToken: "rt" };
    const repos = { contentProviderAuth: { loadByMinistry: mock.fn(async () => [row]), loadByMinistryAndProvider: mock.fn(async () => row) } };
    const controller = new ContentProviderAuthController();
    controller.repos = Object.assign({} as Repos, repos);
    controller.actionWrapper = async (_req, _res, action) => action({ churchId: "c1", checkAccess: (_perm: IPermission): boolean => true } as AuthenticatedUser);
    const list = (await controller.getByMinistry("m1", req({}), res)) as ContentProviderAuth[];
    const one = (await controller.getByMinistryAndProvider("m1", "p1", req({}), res)) as ContentProviderAuth;
    assert.equal(list[0].refreshToken, undefined);
    assert.equal(list[0].accessToken, "at");
    assert.equal(one.refreshToken, undefined);
  });
});
