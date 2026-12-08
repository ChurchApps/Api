import "reflect-metadata";
import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import type express from "express";
import { assertCalledWith } from "../../../../__tests__/assertHelpers.js";
import type { Domain } from "../../models/index.js";

const CaddyHelper = {
  generateJsonData: mock.fn(async () => ({ apps: { http: { servers: { proxy: { routes: [] as unknown[] } } } } })),
  updateCaddy: mock.fn(async () => {}),
  initializeCaddy: mock.fn(async () => ({ success: true }))
};
const DomainHealthHelper = { checkUncheckedDomains: mock.fn(async () => [{ id: "d1" }]) };
mock.module("../MembershipBaseController.js", { exports: { MembershipBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../helpers/index.js", {
  exports: {
    Permissions: { server: { admin: "serverAdmin" }, settings: { edit: "settingsEdit" } },
    CaddyHelper
  }
});
mock.module("../../helpers/DomainHealthHelper.js", { exports: { DomainHealthHelper } });
mock.module("../../models/index.js", { exports: {} });
mock.module("../../repositories/index.js", { exports: { Repos: class {} } });
mock.module("@churchapps/apihelper", { exports: {} });

const { DomainController } = await import("../DomainController.js");

type DomainRequest = express.Request<{}, {}, null>;
type JsonResult = { obj: unknown; status: number };
type DomainControllerOpts = { domainRow?: Domain | null; pairs?: { host: string; dial: string }[]; auChurchId?: string; access?: string[] };

const emptyRes = {} as express.Response;
const asRequest = (partial: Partial<DomainRequest>) => partial as DomainRequest;

function domainController(opts: DomainControllerOpts = {}) {
  const repos = {
    domain: {
      loadByName: mock.fn(async () => ("domainRow" in opts ? opts.domainRow : { id: "d1", churchId: "c1", siteId: "s1", domainName: "x.com", subDomain: "firstchurch" })),
      loadPairs: mock.fn(async () => opts.pairs ?? [{ host: "x.com", dial: "firstchurch.b1.church:443" }])
    }
  };
  const au = { id: "u1", churchId: opts.auChurchId ?? "c1", checkAccess: (perm: string) => (opts.access ?? []).includes(perm) };
  const controller = new DomainController();
  Object.assign(controller, {
    repos,
    actionWrapper: (_req: express.Request, _res: express.Response, action: (user: typeof au) => unknown) => action(au),
    actionWrapperAnon: (_req: express.Request, _res: express.Response, action: () => unknown) => action(),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return { controller, repos };
}

function req(headers: Record<string, string> = {}) {
  return asRequest({ header: ((name: string) => headers[name.toLowerCase()]) as DomainRequest["header"] });
}

function hostmapRes(): Partial<express.Response> {
  return { set: mock.fn(), send: mock.fn() };
}

describe("DomainController admin route authorization", () => {
  const prevKey = process.env.INTERNAL_API_KEY;

  afterEach(() => {
    if (prevKey === undefined) delete process.env.INTERNAL_API_KEY;
    else process.env.INTERNAL_API_KEY = prevKey;
    // jest.clearAllMocks(): the only mocks shared across tests are the helper ones; the rest are made per test.
    for (const fn of [CaddyHelper.generateJsonData, CaddyHelper.updateCaddy, CaddyHelper.initializeCaddy, DomainHealthHelper.checkUncheckedDomains]) fn.mock.resetCalls();
  });

  it("rejects caddy without server admin or internal key", async () => {
    delete process.env.INTERNAL_API_KEY;
    const { controller } = domainController({ access: [] });
    const result = (await controller.caddy(req(), emptyRes)) as JsonResult;
    assert.equal(result.status, 401);
    assert.equal(CaddyHelper.generateJsonData.mock.callCount(), 0);
    assert.equal(CaddyHelper.updateCaddy.mock.callCount(), 0);
  });

  it("rejects caddy/init and health without server admin or internal key", async () => {
    delete process.env.INTERNAL_API_KEY;
    const { controller, repos } = domainController({ access: [] });
    const init = (await controller.caddyInit(req(), emptyRes)) as JsonResult;
    const health = (await controller.runHealthCheck(req(), emptyRes)) as JsonResult;
    assert.equal(init.status, 401);
    assert.equal(health.status, 401);
    assert.equal(CaddyHelper.initializeCaddy.mock.callCount(), 0);
    assert.equal(repos.domain.loadPairs.mock.callCount(), 0);
    assert.equal(DomainHealthHelper.checkUncheckedDomains.mock.callCount(), 0);
  });

  it("serves hostmap anonymously when INTERNAL_API_KEY is not configured", async () => {
    delete process.env.INTERNAL_API_KEY;
    const { controller, repos } = domainController({ access: [] });
    const res = hostmapRes();
    await controller.hostmap(req(), res as express.Response);
    assert.ok(repos.domain.loadPairs.mock.callCount() > 0);
    assertCalledWith(res.send, "x.com firstchurch.b1.church");
  });

  it("rejects hostmap with a wrong x-internal-key when INTERNAL_API_KEY is set", async () => {
    process.env.INTERNAL_API_KEY = "edge-secret";
    const { controller, repos } = domainController({ access: [] });
    const result = (await controller.hostmap(req({ "x-internal-key": "nope" }), hostmapRes() as express.Response)) as JsonResult;
    assert.equal(result.status, 401);
    assert.equal(repos.domain.loadPairs.mock.callCount(), 0);
  });

  it("lets a server admin generate caddy JSON and update live routes", async () => {
    delete process.env.INTERNAL_API_KEY;
    const { controller } = domainController({ access: ["serverAdmin"] });
    const result = (await controller.caddy(req(), emptyRes)) as { apps?: unknown };
    assert.ok(CaddyHelper.generateJsonData.mock.callCount() > 0);
    assert.ok(CaddyHelper.updateCaddy.mock.callCount() > 0);
    assert.notEqual(result.apps, undefined);
  });

  it("lets x-internal-key call hostmap without a JWT", async () => {
    process.env.INTERNAL_API_KEY = "edge-secret";
    const { controller, repos } = domainController({ access: [] });
    const res = hostmapRes();
    await controller.hostmap(req({ "x-internal-key": "edge-secret" }), res as express.Response);
    assert.ok(repos.domain.loadPairs.mock.callCount() > 0);
    assertCalledWith(res.send, "x.com firstchurch.b1.church");
  });

  it("rejects a wrong x-internal-key when the caller is not a server admin", async () => {
    process.env.INTERNAL_API_KEY = "edge-secret";
    const { controller } = domainController({ access: [] });
    const result = (await controller.caddyInit(req({ "x-internal-key": "nope" }), emptyRes)) as JsonResult;
    assert.equal(result.status, 401);
    assert.equal(CaddyHelper.initializeCaddy.mock.callCount(), 0);
  });
});

describe("DomainController public lookup", () => {
  it("returns only subDomain and omits churchId and siteId", async () => {
    const { controller, repos } = domainController();
    const result = (await controller.getPublicByName("x.com", asRequest({}), emptyRes)) as Domain;
    assertCalledWith(repos.domain.loadByName, "x.com");
    assert.deepEqual(result, { subDomain: "firstchurch" });
    assert.equal(result.churchId, undefined);
    assert.equal(result.siteId, undefined);
  });

  it("answers domain ownership with a yes/no and never the churchId", async () => {
    const { controller, repos } = domainController();
    const owned = await controller.getPublicOwnership("x.com", asRequest({ query: { churchId: "c1" } }), emptyRes);
    assert.deepEqual(owned, { owned: true });
    assertCalledWith(repos.domain.loadByName, "x.com");
    const foreign = await controller.getPublicOwnership("x.com", asRequest({ query: { churchId: "c2" } }), emptyRes);
    assert.deepEqual(foreign, { owned: false });
    const anonymous = await controller.getPublicOwnership("x.com", asRequest({ query: {} }), emptyRes);
    assert.deepEqual(anonymous, { owned: false });
  });

  it("returns an empty object when the domain is unknown", async () => {
    const { controller } = domainController({ domainRow: null });
    const result = await controller.getPublicByName("gone.com", asRequest({}), emptyRes);
    assert.deepEqual(result, {});
  });
});
