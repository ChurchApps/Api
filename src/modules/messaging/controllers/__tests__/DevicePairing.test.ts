import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type express from "express";
import type { Device } from "../../models/index.js";
import { assertCalledWith, assertCalledWithMatching, callArgs, objectContains } from "../../../../__tests__/assertHelpers.js";

// Pairing codes are four letters, so pair must not be callable anonymously or without a cap, and a
// re-enrolled device must not keep the church it was paired to before.
mock.module("../../../../shared/infrastructure/index.js", { exports: { BaseController: class { constructor(_module?: string) {} } } });
mock.module("../../repositories/index.js", { exports: { Repos: class {} } });
mock.module("../../../../shared/helpers/Permissions.js", { exports: { Permissions: { content: { edit: "contentEdit" }, messaging: { admin: "messagingAdmin" } } } });
// Recreated in beforeEach (jest mockReset); the module mock calls through this binding.
let mockConsume = mock.fn(async (_userId: string, _churchId: string) => true);
mock.module("../../helpers/DevicePairRateLimiter.js", { exports: { DevicePairRateLimiter: { consume: (userId: string, churchId: string) => mockConsume(userId, churchId) } } });

const { DeviceController } = await import("../DeviceController.js");

type PairResult = { status?: number; success?: boolean };

const liveDevice = (): Device => ({ id: "d1", deviceId: "tv1", appName: "FreePlay", pairingCode: "ABCD", secret: "s", lastActiveDate: new Date() });
const ANON = { id: "", churchId: "", personId: "", checkAccess: () => false };
const ADMIN = { id: "u1", churchId: "c1", personId: "p1", checkAccess: () => true };

function makeController(principal: typeof ADMIN, device: Device | null = liveDevice()) {
  const repo = {
    loadByPairingCode: mock.fn(async () => device),
    loadByDeviceId: mock.fn(async () => device),
    claim: mock.fn(async () => true),
    save: mock.fn(async (d: Device) => d)
  };
  const controller = new DeviceController();
  Object.assign(controller, {
    repos: { device: repo },
    actionWrapper: (_req: express.Request, _res: express.Response, action: (a: typeof principal) => unknown) => action(principal),
    actionWrapperAnon: (_req: express.Request, _res: express.Response, action: () => unknown) => action(),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return { controller, repo };
}

const pairReq = { query: {}, headers: {} } as express.Request<{}, {}, {}>;
const res = {} as express.Response;

describe("DeviceController.pair", () => {
  beforeEach(() => { mockConsume = mock.fn(async (_userId: string, _churchId: string) => true); });

  it("refuses an anonymous caller and never claims the device", async () => {
    const { controller, repo } = makeController(ANON);
    const result = (await controller.pair("ABCD", pairReq, res)) as PairResult;
    assert.equal(result.status, 401);
    assert.equal(repo.claim.mock.callCount(), 0);
  });

  it("refuses once the caller has used up its pairing attempts", async () => {
    mockConsume.mock.mockImplementation(async () => false);
    const { controller, repo } = makeController(ADMIN);
    const result = (await controller.pair("ABCD", pairReq, res)) as PairResult;
    assert.equal(result.status, 429);
    assert.equal(repo.loadByPairingCode.mock.callCount(), 0);
    assert.equal(repo.claim.mock.callCount(), 0);
  });

  it("counts the attempt against the signed-in user and church", async () => {
    const { controller } = makeController(ADMIN);
    await controller.pair("ABCD", pairReq, res);
    assertCalledWith(mockConsume, "u1", "c1");
  });

  it("still pairs a live code for a signed-in user", async () => {
    const { controller, repo } = makeController(ADMIN);
    const result = (await controller.pair("ABCD", pairReq, res)) as PairResult;
    assert.equal(result.success, true);
    assert.ok(callArgs(repo.claim).some((args) => args.length === 3 && args[0] === "d1" && objectContains(args[1], { churchId: "c1", personId: "p1" })));
  });
});

describe("DeviceController.enrollAnon on a known device", () => {
  it("drops the church and person it was paired to", async () => {
    const paired = { ...liveDevice(), churchId: "c1", personId: "p1", contentType: "freeplayScreen", contentId: "sg1" };
    const { controller, repo } = makeController(ANON, paired);
    repo.loadByPairingCode.mock.mockImplementation(async () => null);
    await controller.enrollAnon({ body: { deviceId: "tv1" } } as express.Request<{}, {}, Device>, res);
    assertCalledWithMatching(repo.save, { churchId: null, personId: null, contentType: null, contentId: null });
  });
});

describe("DeviceController.save", () => {
  const lastSeen = new Date("2026-10-01T00:00:00Z");
  const saveExisting = async (existing: Device) => {
    const { controller, repo } = makeController(ADMIN);
    Object.assign(repo, { loadById: mock.fn(async () => existing), convertAllToModel: (_c: string, d: Device[]) => d });
    await controller.save({ body: [{ id: "d1", label: "Lobby" }] } as express.Request<{}, {}, Device[]>, res);
    return repo.save.mock.calls[0].arguments[0];
  };

  it("doesn't make a screen look online when someone edits it", async () => {
    assert.equal((await saveExisting({ ...liveDevice(), lastActiveDate: lastSeen })).lastActiveDate, lastSeen);
  });

  it("still marks a phone active when it registers again", async () => {
    assert.ok((await saveExisting({ id: "d1", appName: "B1Mobile", lastActiveDate: lastSeen })).lastActiveDate > lastSeen);
  });
});
