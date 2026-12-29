import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type express from "express";
import type { Gateway } from "../../models/index.js";
import { assertCalledWith } from "../../../../__tests__/assertHelpers.js";

let loadMulipleChurches = mock.fn<(...args: unknown[]) => Promise<unknown>>();
mock.module("../../../../shared/infrastructure/index.js", { exports: { BaseController: class {} } });
// The getter reads the current mock, which beforeEach recreates (jest's mockReset).
mock.module("../../../../shared/infrastructure/RepoManager.js", { exports: { RepoManager: { getRepos: mock.fn(async () => ({ setting: { loadMulipleChurches: (...args: unknown[]) => loadMulipleChurches(...args) } })) } } });
mock.module("../../../../shared/helpers/ExchangeRateHelper.js", { exports: { ExchangeRateHelper: { getRateTable: mock.fn() } } });
const validateCredentials = mock.fn(async () => {});
mock.module("../../../../shared/helpers/GatewayService.js", { exports: { GatewayService: { validateCredentials, createProduct: mock.fn(async (): Promise<null> => null), deleteWebhooks: mock.fn(), createWebhook: mock.fn() } } });
mock.module("@churchapps/apihelper", { exports: { EncryptionHelper: { encrypt: (v: string) => "enc:" + v } } });
mock.module("../../../../shared/helpers/Permissions.js", { exports: { Permissions: { settings: { edit: "settingsEdit" } } } });
mock.module("../../helpers/GatewayAlertHelper.js", { exports: { GatewayAlertHelper: { notify: mock.fn(async () => {}) } } });
mock.module("../../repositories/index.js", { exports: {} });
mock.module("../../models/index.js", { exports: {} });

const { GatewayController } = await import("../GatewayController.js");

const makeController = () => {
  const controller = new GatewayController();
  const save = mock.fn(async (g: Gateway) => g);
  const au = { churchId: "CHU1", checkAccess: () => true };
  Object.assign(controller, {
    repos: { gateway: { save, loadAll: async (): Promise<Gateway[]> => [], convertAllToModel: (_c: string, rows: Gateway[]) => rows } },
    actionWrapper: (_req: express.Request, _res: express.Response, action: (a: typeof au) => unknown) => action(au),
    validateProviderSettings: (_p: string, s: unknown) => s,
    normalizeEnvironment: (e: unknown) => e
  });
  return { controller, save };
};

const saveGateway = async (gateway: Gateway) => {
  const { controller, save } = makeController();
  await controller.save({ body: [gateway], hostname: "localhost" } as express.Request, {} as express.Response);
  return save.mock.calls[0].arguments[0];
};

describe("GatewayController.save currency", () => {
  beforeEach(() => { loadMulipleChurches = mock.fn(); });

  it("inherits the church currency setting when the gateway has none", async () => {
    loadMulipleChurches.mock.mockImplementation(async () => [{ keyName: "currency", value: "kes" }]);
    const saved = await saveGateway({ provider: "stripe" });
    assert.equal(saved.currency, "kes");
    assertCalledWith(loadMulipleChurches, ["currency"], ["CHU1"]);
  });

  it("keeps an explicit gateway currency", async () => {
    loadMulipleChurches.mock.mockImplementation(async () => [{ keyName: "currency", value: "kes" }]);
    const saved = await saveGateway({ provider: "stripe", currency: "eur" });
    assert.equal(saved.currency, "eur");
  });

  it("falls back to USD with no church setting", async () => {
    loadMulipleChurches.mock.mockImplementation(async () => []);
    const saved = await saveGateway({ provider: "stripe" });
    assert.equal(saved.currency, "USD");
  });

  it("falls back to USD when the settings lookup fails", async () => {
    loadMulipleChurches.mock.mockImplementation(async () => { throw new Error("db down"); });
    const saved = await saveGateway({ provider: "stripe", currency: "" });
    assert.equal(saved.currency, "USD");
  });
});

describe("GatewayController.save with keys the provider refuses", () => {
  it("saves nothing and tells the admin what is wrong", async () => {
    validateCredentials.mock.mockImplementationOnce(async () => { throw new Error("PawaPay did not accept this API token."); });
    const { controller, save } = makeController();
    Object.assign(controller, { json: (obj: unknown, status: number) => ({ obj, status }) });
    const result = await controller.save({ body: [{ provider: "pawapay", currency: "zmw" }], hostname: "localhost" } as express.Request, {} as express.Response);
    assert.deepEqual(result, { obj: { message: "PawaPay did not accept this API token." }, status: 400 });
    assert.equal(save.mock.callCount(), 0);
  });
});
