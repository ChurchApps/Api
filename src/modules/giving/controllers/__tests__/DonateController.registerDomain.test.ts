import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type express from "express";
import type { DonateController as DonateControllerType } from "../DonateController.js";
import { objectContains } from "../../../../__tests__/assertHelpers.js";

mock.module("../../../../shared/modules/index.js", { exports: { getContentModuleGateway: () => ({ hasRegistrationPayment: async () => false }), getMembershipModuleGateway: () => ({ loadChurch: async (): Promise<null> => null, loadCampusTimeZone: async (): Promise<null> => null }) } });
mock.module("../GivingBaseController.js", { exports: { GivingBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../../../shared/helpers/Permissions.js", { exports: { Permissions: { donations: { edit: "donationsEdit" } } } });
mock.module("../../../../shared/helpers/Environment.js", { exports: { Environment: { membershipApi: "http://membership" } } });
mock.module("../../../../shared/helpers/TransactionalEmailHelper.js", { exports: { TransactionalEmailHelper: {} } });
mock.module("../../models/index.js", { exports: {} });
// UniqueIdHelper: EventLogRepo (loaded through DonateController) imports it; Jest's factory mock gave it undefined too.
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: undefined, CurrencyHelper: {} } });
const axiosGet = mock.fn(async (_url: string): Promise<unknown> => undefined);
mock.module("axios", { exports: { default: { get: axiosGet, post: mock.fn() } } });
const GatewayService = {
  getGatewayForChurch: mock.fn(async (..._args: unknown[]): Promise<unknown> => ({ id: "GAT1", provider: "Stripe", churchId: "CHU1" })),
  registerPaymentMethodDomain: mock.fn(async (..._args: unknown[]): Promise<unknown> => ({ id: "pmd_1", created: true }))
};
mock.module("../../../../shared/helpers/GatewayService.js", { exports: { GatewayService } });

const { DonateController } = await import("../DonateController.js");

function makeController() {
  const controller = new DonateController();
  Object.assign(controller, {
    repos: { gateway: {} },
    actionWrapperAnon: (_req: express.Request, _res: express.Response, action: () => unknown) => action(),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  DonateController["registeredDomains"].clear();
  return controller;
}

function mockLookups(opts: { subDomain?: string; domainChurchId?: string } = {}) {
  axiosGet.mock.mockImplementation(async (url: string) => {
    if (url.includes("/churches/lookup/")) return { data: { id: "CHU1", subDomain: opts.subDomain ?? "grace" } };
    if (url.includes("/domains/public/owner/")) return { data: { owned: !!opts.domainChurchId && url.includes("churchId=" + opts.domainChurchId) } };
    throw new Error("unexpected url " + url);
  });
}

type Result = { obj?: unknown; status?: number; registered?: boolean; created?: boolean; reason?: string };

const post = async (controller: DonateControllerType, body: { churchId?: string; domain?: string }) => (await controller.registerDomain({ body } as express.Request, {} as express.Response)) as Result;

describe("DonateController register-domain", () => {
  beforeEach(() => {
    // jest.clearAllMocks()
    axiosGet.mock.resetCalls();
    GatewayService.getGatewayForChurch.mock.resetCalls();
    GatewayService.registerPaymentMethodDomain.mock.resetCalls();
    GatewayService.registerPaymentMethodDomain.mock.mockImplementation(async () => ({ id: "pmd_1", created: true }));
    GatewayService.getGatewayForChurch.mock.mockImplementation(async () => ({ id: "GAT1", provider: "Stripe", churchId: "CHU1" }));
  });

  it("rejects a domain that belongs to no church", async () => {
    mockLookups({ domainChurchId: undefined });
    const result = await post(makeController(), { churchId: "CHU1", domain: "evil.example.com" });
    assert.equal(result.status, 400);
    assert.equal(GatewayService.registerPaymentMethodDomain.mock.callCount(), 0);
  });

  it("rejects a domain registered to a different church", async () => {
    mockLookups({ domainChurchId: "CHU2" });
    const result = await post(makeController(), { churchId: "CHU1", domain: "other-church.org" });
    assert.equal(result.status, 400);
    assert.equal(GatewayService.registerPaymentMethodDomain.mock.callCount(), 0);
  });

  it("registers the church's own b1.church subdomain", async () => {
    mockLookups();
    const result = await post(makeController(), { churchId: "CHU1", domain: "https://grace.b1.church/donate" });
    assert.deepEqual(result, { registered: true, created: true });
    // toHaveBeenCalledWith(objectContaining({ id: "GAT1" }), "grace.b1.church")
    assert.ok(GatewayService.registerPaymentMethodDomain.mock.calls.some(({ arguments: a }) => a.length === 2 && objectContains(a[0], { id: "GAT1" }) && a[1] === "grace.b1.church"));
  });

  it("registers a custom domain owned by the church", async () => {
    mockLookups({ domainChurchId: "CHU1" });
    const result = await post(makeController(), { churchId: "CHU1", domain: "gracechurch.org" });
    assert.deepEqual(result, { registered: true, created: true });
  });

  it("does not call the gateway twice for the same church and domain", async () => {
    mockLookups();
    const controller = makeController();
    await post(controller, { churchId: "CHU1", domain: "grace.b1.church" });
    const second = await post(controller, { churchId: "CHU1", domain: "grace.b1.church" });
    assert.deepEqual(second, { registered: true, created: false });
    assert.equal(GatewayService.registerPaymentMethodDomain.mock.callCount(), 1);
  });

  it("skips the gateway round trip for local hosts", async () => {
    mockLookups();
    const result = await post(makeController(), { churchId: "CHU1", domain: "grace.localtest.me:3301" });
    assert.deepEqual(result, { registered: false, reason: "local" });
    assert.equal(GatewayService.registerPaymentMethodDomain.mock.callCount(), 0);
  });

  it("reports unsupported when the provider has no wallet domain hook", async () => {
    mockLookups();
    GatewayService.registerPaymentMethodDomain.mock.mockImplementation(async () => null);
    const result = await post(makeController(), { churchId: "CHU1", domain: "grace.b1.church" });
    assert.deepEqual(result, { registered: false, reason: "unsupported" });
  });

  it("rejects a missing or malformed domain", async () => {
    mockLookups();
    const controller = makeController();
    assert.equal((await post(controller, { churchId: "CHU1" })).status, 400);
    assert.equal((await post(controller, { churchId: "CHU1", domain: "not a domain" })).status, 400);
  });
});
