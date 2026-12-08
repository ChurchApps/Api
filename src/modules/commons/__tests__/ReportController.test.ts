import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import { assertCalledWithArgs, clearCalls, objectContaining } from "./matchers.js";
import type express from "express";
import type { AuthenticatedUser } from "@churchapps/apihelper";
import type { Asset, Report } from "../models/index.js";

mock.module("../controllers/CommonsBaseController.js", { exports: { CommonsBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
const notifyReportReceived = mock.fn(async () => {});
const hits = new Map<string, number>();
const consumeRateLimit = mock.fn(async (buckets: { key: string; max: number }[]) => {
  if (buckets.some((b) => (hits.get(b.key) || 0) >= b.max)) return false;
  for (const b of buckets) hits.set(b.key, (hits.get(b.key) || 0) + 1);
  return true;
});
const ipHash = mock.fn((): string => "ip-unique");
const clientIp = mock.fn(() => "1.2.3.4");
mock.module("../helpers/index.js", { exports: { ipHash, clientIp, consumeRateLimit: (...a: Parameters<typeof consumeRateLimit>) => consumeRateLimit(...a), CommonsMailHelper: { notifyReportReceived } } });
mock.module("../../../shared/helpers/Environment.js", { exports: { Environment: { currentEnvironment: "prod" } } });

const { CommonsReportController } = await import("../controllers/CommonsReportController.js");

type JsonOut = { obj: unknown; status: number };
type CreateRequest = Parameters<CommonsReportController["create"]>[0];
const request = (r: Partial<CreateRequest>) => r as CreateRequest;
const res = {} as express.Response;

function reportController(signedIn = true) {
  const repos = {
    report: { create: mock.fn(async (r: Report): Promise<Report> => ({ ...r, id: "rep00000001" })) },
    asset: { loadById: mock.fn(async (id: string): Promise<Asset> => ({ id, name: "Old Hymn" })) }
  };
  const au: Partial<AuthenticatedUser> = signedIn
    ? { id: "user0000001", email: "writer@example.com", firstName: "Ada", lastName: "Crosby", checkAccess: () => false }
    : { checkAccess: () => false };
  const controller = new CommonsReportController();
  Object.assign(controller, {
    repos,
    actionWrapper: (_req: express.Request, _res: express.Response, action: (u: AuthenticatedUser) => Promise<unknown>) => action(au as AuthenticatedUser),
    json: (obj: unknown, status: number): JsonOut => ({ obj, status })
  });
  return { controller, repos };
}

describe("CommonsReportController.create", () => {
  beforeEach(() => {
    clearCalls(notifyReportReceived, consumeRateLimit, ipHash, clientIp);
    ipHash.mock.mockImplementation(() => `ip-${Math.random()}`);
  });

  it("lets a signed-in writer request removal with assetId and details only", async () => {
    const { controller, repos } = reportController();
    const result = await controller.create(request({ body: { reporterRole: "writer", assetId: "asset000001", details: "please take this down", reason: "copyright" } }), res);
    assert.deepEqual(result, { id: "rep00000001" });
    assertCalledWithArgs(repos.report.create, objectContaining({
      assetId: "asset000001",
      details: "please take this down",
      reason: "copyright",
      reporterRole: "writer",
      reporterUserId: "user0000001",
      name: "Ada Crosby",
      email: "writer@example.com",
      contentText: "Old Hymn"
    }));
  });

  it("accepts reason=other for a writer request and still rate-limits", async () => {
    ipHash.mock.mockImplementation(() => "ip-same");
    const { controller, repos } = reportController();
    await controller.create(request({ body: { reporterRole: "writer", assetId: "asset000001", details: "x", reason: "other" } }), res);
    assertCalledWithArgs(repos.report.create, objectContaining({ reason: "other" }));
    await controller.create(request({ body: { reporterRole: "writer", assetId: "asset000001", details: "y", reason: "other" } }), res);
    await controller.create(request({ body: { reporterRole: "writer", assetId: "asset000001", details: "z", reason: "other" } }), res);
    const limited = await controller.create(request({ body: { reporterRole: "writer", assetId: "asset000001", details: "nope", reason: "other" } }), res) as JsonOut;
    assert.equal(limited.status, 429);
  });

  it("acknowledges the reporter with the stored report, and skips the email on a rejected report", async () => {
    const { controller } = reportController(false);
    await controller.create(request({ body: { contentText: "Hymn", details: "stolen", reason: "copyright", name: "Rep Orter", email: "reporter@example.com", signature: "Rep Orter", reporterRole: "owner" } }), res);
    assertCalledWithArgs(notifyReportReceived, objectContaining({ id: "rep00000001", email: "reporter@example.com", contentText: "Hymn" }));
    notifyReportReceived.mock.resetCalls();
    await controller.create(request({ body: { contentText: "Hymn", details: "stolen", reason: "copyright" } }), res);
    assert.equal(notifyReportReceived.mock.callCount(), 0);
  });

  it("still requires name, email and signature for anonymous copyright reports", async () => {
    const { controller, repos } = reportController(false);
    const result = await controller.create(request({ body: { contentText: "Hymn", details: "stolen", reason: "copyright" } }), res) as JsonOut;
    assert.equal(result.status, 400);
    assert.equal(repos.report.create.mock.callCount(), 0);
  });

  it("limits reports per recipient email even across addresses", async () => {
    const { controller } = reportController(false);
    const body = { contentText: "Hymn", details: "d", reason: "ai", email: "victim@example.com" };
    for (let i = 0; i < 3; i++) await controller.create(request({ body }), res);
    const limited = await controller.create(request({ body }), res) as JsonOut;
    assert.equal(limited.status, 429);
  });
});
