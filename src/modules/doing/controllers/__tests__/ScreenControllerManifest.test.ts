import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type express from "express";

mock.module("../DoingBaseController.js", { exports: { DoingBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../../../shared/helpers/index.js", { exports: { Permissions: { plans: { edit: "plansEdit" } } } });
const device = { id: "d1", deviceId: "tv1", churchId: "c1", secret: "s", contentType: "freeplayScreen", contentId: "G", status: {} as Record<string, unknown>, lastActiveDate: undefined as Date | undefined };
const logAppUse = mock.fn(async (..._args: unknown[]): Promise<void> => undefined);
mock.module("../../../../shared/modules/index.js", {
  exports: {
    getMessagingModuleGateway: () => ({
      loadDeviceByDeviceId: async () => device,
      saveDeviceStatus: async (_c: string, _id: string, status: Record<string, unknown>) => { Object.assign(device, { status, lastActiveDate: new Date() }); }
    }),
    getMembershipModuleGateway: () => ({ logAppUse })
  }
});
let incomplete = false;
let configHash = "h1";
const configState = mock.fn(async () => ({ configHash, hasProviderFolder: false }));
const buildCached = mock.fn(async (..._args: unknown[]) => ({ rev: "r1", ...(incomplete ? { incomplete } : {}) }));
mock.module("../../helpers/ScreenManifestHelper.js", { exports: { ScreenManifestHelper: { buildCached, configState } } });

const { ScreenController } = await import("../ScreenController.js");
const controller = Object.assign(new ScreenController(), { actionWrapperAnon: (_req: unknown, _res: unknown, action: () => unknown) => action() });
const request = (more: object = {}) => ({ query: {}, header: (name: string) => (name === "x-device-secret" ? "s" : undefined), ...more }) as unknown as express.Request<{}, {}, unknown>;
const fetchManifest = (query = {}) => controller.manifest("tv1", request({ query }), {} as express.Response) as Promise<{ status?: number; rev?: string }>;

describe("ScreenController.manifest for a TV that can't handle unresolved events", () => {
  beforeEach(() => { incomplete = false; configHash = "h1"; device.status = {}; });

  it("fails the request while a provider is down, so the TV keeps its files", async () => {
    assert.equal((await fetchManifest()).rev, "r1");
    // A TV report in between replaces the status but not what the server noted.
    await controller.status("tv1", request({ body: { manifestRev: "r1" } }), {} as express.Response);
    incomplete = true;
    assert.equal((await fetchManifest()).status, 503);
  });

  it("answers once the calendar was edited, the saved schedule is running out, or the TV never had one", async () => {
    incomplete = true;
    assert.equal((await fetchManifest()).rev, "r1");
    device.status = { served: { configHash: "h1", at: new Date(Date.now() - 6.5 * 86400000).toISOString() } };
    assert.equal((await fetchManifest()).rev, "r1");
    device.status = { served: { configHash: "h1", at: new Date().toISOString() } };
    configHash = "h2";
    assert.equal((await fetchManifest()).rev, "r1");
  });

  it("always answers a newer TV, and asks for the unresolved events", async () => {
    device.status = { served: { configHash: "h1", at: new Date().toISOString() } };
    incomplete = true;
    assert.equal((await fetchManifest({ unresolved: "1" })).rev, "r1");
    assert.equal(buildCached.mock.calls.at(-1).arguments[5], true);
  });

  it("reads the setup while the manifest builds, and not at all for a newer TV", async () => {
    configState.mock.resetCalls();
    let readDuringBuild = 0;
    buildCached.mock.mockImplementationOnce(async () => {
      await new Promise((r) => setImmediate(r));
      readDuringBuild = configState.mock.callCount();
      return { rev: "r1" };
    });
    await fetchManifest();
    assert.equal(readDuringBuild, 1);
    assert.equal((device.status.served as { configHash: string }).configHash, "h1");
    await fetchManifest({ unresolved: "1" });
    assert.equal(configState.mock.callCount(), 1);
  });
});

describe("ScreenController counts a church's screens", () => {
  const report = () => controller.status("tv1", request({ body: {} }), {} as express.Response) as Promise<{ configHash?: string }>;
  beforeEach(() => { logAppUse.mock.resetCalls(); device.lastActiveDate = new Date(Date.now() - 86400000); incomplete = false; });

  it("once a day for each TV, whether it reports or fetches first", async () => {
    await fetchManifest();
    await report();
    await report();
    assert.deepEqual(logAppUse.mock.calls.map((c) => c.arguments), [["c1", "FreePlay"]]);
  });

  it("without failing the TV when the record can't be written", async () => {
    logAppUse.mock.mockImplementationOnce(async () => { throw new Error("directory is down"); });
    assert.equal((await report()).configHash, configHash);
  });
});
