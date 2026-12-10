/** The browser presenter cannot send the drive's bearer on <img>/<video>, so it asks for the same playable link the TV manifest gets. */
import "reflect-metadata";
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock, type Mock } from "node:test";
import type express from "express";
import type { AuthenticatedUser, IPermission } from "@churchapps/apihelper";
import type { Repos } from "../../repositories/index.js";

mock.module("../DoingBaseController.js", { exports: { DoingBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../../../shared/helpers/index.js", { exports: { Permissions: { plans: { edit: "plansEdit" } } } });
mock.module("@churchapps/content-providers", { exports: { getProvider: (): unknown => undefined, DEFAULT_MANIFEST_INDEX_URL: undefined, fetchProviderConfig: undefined, getProviderConfig: undefined } });
let mockGetAuth: Mock<(churchId: string, ministryId: string | undefined, providerId: string) => Promise<unknown>>;
mock.module("../../helpers/ProviderAuthHelper.js", { exports: { ProviderAuthHelper: { getAuth: (_repos: unknown, churchId: string, ministryId: string | undefined, providerId: string) => mockGetAuth(churchId, ministryId, providerId) } } });

const { ProviderProxyController } = await import("../ProviderProxyController.js");

type Route = { getPlayableUrl: (req: express.Request, res: express.Response) => Promise<unknown> };
const req = (body: unknown) => ({ body }) as express.Request;
const res = {} as express.Response;

function makeController(canEdit = true) {
  const controller = new ProviderProxyController();
  controller.repos = {} as Repos;
  controller.actionWrapper = async (_req, _res, action) => action({ churchId: "c1", checkAccess: (_perm: IPermission): boolean => canEdit } as AuthenticatedUser);
  return controller as unknown as Route;
}

describe("ProviderProxyController.getPlayableUrl", () => {
  const realFetch = global.fetch;
  beforeEach(() => { mockGetAuth = mock.fn(async () => ({ access_token: "tok" })); });
  afterEach(() => { global.fetch = realFetch; });

  it("returns OneDrive's pre-signed link with no header", async () => {
    const fetchMock = mock.fn(async () => new Response(null, { status: 302, headers: { location: "https://signed.example.com/f" } }));
    global.fetch = fetchMock;
    const result = await makeController().getPlayableUrl(req({ providerId: "onedrive", fileId: "FILE1" }), res);
    assert.deepEqual(result, { url: "https://signed.example.com/f" });
    assert.equal(fetchMock.mock.calls[0].arguments[0], "https://graph.microsoft.com/v1.0/me/drive/items/FILE1/content");
    assert.deepEqual(mockGetAuth.mock.calls[0].arguments, ["c1", undefined, "onedrive"]);
  });

  it("returns Drive's alt=media url with the church's bearer", async () => {
    const result = await makeController().getPlayableUrl(req({ providerId: "googledrive", fileId: "F2", ministryId: "m1" }), res);
    assert.deepEqual(result, { url: "https://www.googleapis.com/drive/v3/files/F2?alt=media", headers: { Authorization: "Bearer tok" } });
    assert.deepEqual(mockGetAuth.mock.calls[0].arguments, ["c1", "m1", "googledrive"]);
  });

  it("refuses a provider that is not connected", async () => {
    mockGetAuth = mock.fn(async (): Promise<null> => null);
    assert.equal((await makeController().getPlayableUrl(req({ providerId: "onedrive", fileId: "FILE1" }), res) as { status: number }).status, 400);
  });

  it("refuses providers without direct links and missing file ids", async () => {
    assert.equal((await makeController().getPlayableUrl(req({ providerId: "lessonschurch", fileId: "x" }), res) as { status: number }).status, 400);
    assert.equal((await makeController().getPlayableUrl(req({ providerId: "onedrive" }), res) as { status: number }).status, 400);
    assert.equal(mockGetAuth.mock.callCount(), 0);
  });

  it("needs plans.edit", async () => {
    assert.equal((await makeController(false).getPlayableUrl(req({ providerId: "onedrive", fileId: "FILE1" }), res) as { status: number }).status, 401);
    assert.equal(mockGetAuth.mock.callCount(), 0);
  });
});
