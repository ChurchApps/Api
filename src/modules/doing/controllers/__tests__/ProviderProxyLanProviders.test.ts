import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";
import type { AuthenticatedUser, IPermission } from "@churchapps/apihelper";
import type { Repos } from "../../repositories/index.js";
import { objectContains } from "../../../../__tests__/assertHelpers.js";

mock.module("../DoingBaseController.js", { exports: { DoingBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../../../shared/helpers/index.js", { exports: { Permissions: { plans: { edit: "plansEdit" } } } });
const mockGetProvider = mock.fn((_id: string): unknown => undefined);
// Only getProvider is used; the rest are imported by CustomProviderResolver (jest's auto-undefined).
mock.module("@churchapps/content-providers", { exports: { getProvider: (id: string) => mockGetProvider(id), DEFAULT_MANIFEST_INDEX_URL: undefined, fetchProviderConfig: undefined, getProviderConfig: undefined } });
const mockGetAuth = mock.fn(async () => ({ access_token: "x", refresh_token: "{}" }));
mock.module("../../helpers/ProviderAuthHelper.js", { exports: { ProviderAuthHelper: { getAuth: () => mockGetAuth() } } });

const { ProviderProxyController } = await import("../ProviderProxyController.js");

const req = (r: Partial<express.Request>) => r as express.Request;
const res = {} as express.Response;

// LAN providers (FreeShow) are reached by the TV on the church network; the cloud proxy must not
// make requests to whatever address is stored in their auth.
const lanProvider = () => ({ requiresAuth: true, authTypes: ["network_discovery"], browse: mock.fn(async () => []), getPlaylist: mock.fn(async () => []), getPresentations: mock.fn(async (): Promise<null> => null), getInstructions: mock.fn(async (): Promise<null> => null), getExpandedInstructions: mock.fn(async (): Promise<null> => null) });
const cloudProvider = () => ({ requiresAuth: false, authTypes: ["none"], browse: mock.fn(async () => [{ id: "f1" }]) });

function makeController() {
  const controller = new ProviderProxyController();
  controller.repos = {} as Repos;
  controller.actionWrapper = async (_req, _res, action) => action({ churchId: "c1", checkAccess: (_perm: IPermission): boolean => true } as AuthenticatedUser);
  return controller;
}

describe("ProviderProxyController with a LAN provider", () => {
  const routes = ["browse", "getPresentations", "getPlaylist", "getInstructions", "getExpandedInstructions"] as const;

  for (const route of routes) {
    it(`${route} refuses it without calling the provider`, async () => {
      const provider = lanProvider();
      mockGetProvider.mock.mockImplementation(() => provider);
      await assert.rejects(makeController()[route](req({ body: { providerId: "freeshow", path: "/x" } }), res), (e: unknown) => objectContains(e, { status: 400 }));
      assert.equal(provider[route].mock.callCount(), 0);
    });
  }

  it("still proxies a cloud provider", async () => {
    const provider = cloudProvider();
    mockGetProvider.mock.mockImplementation(() => provider);
    assert.deepEqual(await makeController().browse(req({ body: { providerId: "lessonschurch", path: "/" } }), res), [{ id: "f1" }]);
  });
});
