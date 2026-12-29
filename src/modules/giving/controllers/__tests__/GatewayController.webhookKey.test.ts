import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type express from "express";
import type { Gateway } from "../../models/index.js";

// Prod 2026-12-10..12-13: 38 Kingdom Funding (NMI) webhooks rejected with "no signing key configured for this
// church". NMI webhooks and their signing keys are set up by hand in the NMI portal and typed into B1Admin, but
// outside localhost POST /giving/gateways replaced the typed key with the provisioned webhook's secret, and the
// Kingdom Funding provider provisions nothing ({ id: "", secret: "" }), so every save stored an empty key.
const createWebhook = mock.fn(async (..._args: unknown[]): Promise<{ id: string; secret?: string }> => ({ id: "", secret: "" }));
const createProduct = mock.fn(async (..._args: unknown[]): Promise<string | null> => null);
const deleteWebhooks = mock.fn(async (..._args: unknown[]): Promise<void> => undefined);
mock.module("../../../../shared/infrastructure/index.js", { exports: { BaseController: class {} } });
mock.module("../../../../shared/infrastructure/RepoManager.js", { exports: { RepoManager: { getRepos: mock.fn(async () => ({ setting: { loadMulipleChurches: async (): Promise<unknown[]> => [] } })) } } });
mock.module("../../../../shared/helpers/ExchangeRateHelper.js", { exports: { ExchangeRateHelper: { getRateTable: mock.fn() } } });
mock.module("../../../../shared/helpers/GatewayService.js", { exports: { GatewayService: { validateCredentials: async () => {}, createProduct: (...args: unknown[]) => createProduct(...args), deleteWebhooks: (...args: unknown[]) => deleteWebhooks(...args), createWebhook: (...args: unknown[]) => createWebhook(...args) } } });
mock.module("@churchapps/apihelper", { exports: { EncryptionHelper: { encrypt: (v: string) => "enc:" + v } } });
mock.module("../../../../shared/helpers/Permissions.js", { exports: { Permissions: { settings: { edit: "settingsEdit" } } } });
const notify = mock.fn(async (..._args: unknown[]): Promise<void> => undefined);
mock.module("../../helpers/GatewayAlertHelper.js", { exports: { GatewayAlertHelper: { notify } } });
mock.module("../../repositories/index.js", { exports: {} });
mock.module("../../models/index.js", { exports: {} });

const { GatewayController } = await import("../GatewayController.js");

const saveGateway = async (gateway: Gateway, existing?: Partial<Gateway>) => {
  const controller = new GatewayController();
  const save = mock.fn(async (g: Gateway) => g);
  const au = { churchId: "CHU1", checkAccess: () => true };
  Object.assign(controller, {
    repos: { gateway: { save, loadAll: async (): Promise<Gateway[]> => [], load: mock.fn(async () => existing ?? null), convertAllToModel: (_c: string, rows: Gateway[]) => rows } },
    actionWrapper: (_req: express.Request, _res: express.Response, action: (a: typeof au) => unknown) => action(au),
    validateProviderSettings: (_p: string, s: unknown) => s,
    normalizeEnvironment: (e: unknown) => e
  });
  const req = { body: [gateway], hostname: "api.example.org", protocol: "https", get: () => "https" } as unknown as express.Request;
  await controller.save(req, {} as express.Response);
  assert.equal(save.mock.callCount(), 1);
  return save.mock.calls[0].arguments[0];
};

describe("GatewayController.save webhook signing key", () => {
  beforeEach(() => {
    createWebhook.mock.resetCalls();
    createWebhook.mock.mockImplementation(async () => ({ id: "", secret: "" }));
  });

  it("keeps the key the admin typed when the provider provisions no webhook (Kingdom Funding)", async () => {
    const saved = await saveGateway({ provider: "kingdomfunding", publicKey: "pub", privateKey: "priv", webhookKey: "nmi-signing-key" });
    assert.equal(saved.webhookKey, "enc:nmi-signing-key");
  });

  it("keeps the stored key when a resave leaves the key blank", async () => {
    const saved = await saveGateway({ id: "g1", provider: "kingdomfunding", publicKey: "pub", privateKey: "priv", payFees: true }, { id: "g1", provider: "kingdomfunding", webhookKey: "enc:stored-key" });
    assert.equal(saved.webhookKey, "enc:stored-key");
  });

  it("still stores the secret of a webhook the provider provisioned (Stripe)", async () => {
    createWebhook.mock.mockImplementation(async () => ({ id: "we_1", secret: "whsec_1" }));
    const saved = await saveGateway({ provider: "stripe", publicKey: "pk", privateKey: "sk" });
    assert.equal(saved.webhookKey, "enc:whsec_1");
  });
});

// ChurchAppsSupport#1866: B1Admin never gets the secret key back, so changing any other giving setting sends it blank.
describe("GatewayController.save blank secret key", () => {
  beforeEach(() => {
    createWebhook.mock.resetCalls();
    createProduct.mock.resetCalls();
    deleteWebhooks.mock.resetCalls();
    createWebhook.mock.mockImplementation(async () => ({ id: "", secret: "" }));
    createProduct.mock.mockImplementation(async () => "prod_new");
  });

  it("rebuilds the Stripe webhook with the stored key and keeps the stored product", async () => {
    createWebhook.mock.mockImplementation(async () => ({ id: "we_2", secret: "whsec_2" }));
    const saved = await saveGateway({ id: "g1", provider: "stripe", publicKey: "pk", payFees: true }, { id: "g1", provider: "Stripe", privateKey: "enc:stored-sk", webhookKey: "enc:whsec_1", productId: "prod_1" });
    assert.equal((deleteWebhooks.mock.calls[0].arguments[0] as Gateway).privateKey, "enc:stored-sk");
    assert.equal((createWebhook.mock.calls[0].arguments[0] as Gateway).privateKey, "enc:stored-sk");
    assert.equal(saved.privateKey, "enc:stored-sk");
    assert.equal(saved.webhookKey, "enc:whsec_2");
    assert.equal(saved.productId, "prod_1");
    assert.equal(createProduct.mock.callCount(), 0);
  });

  it("keeps the stored key for a provider that provisions nothing (Kingdom Funding)", async () => {
    const saved = await saveGateway({ id: "g1", provider: "kingdomfunding", publicKey: "pub", payFees: true }, { id: "g1", provider: "kingdomfunding", privateKey: "enc:stored-priv", webhookKey: "enc:stored-key" });
    assert.equal(saved.privateKey, "enc:stored-priv");
    assert.equal(saved.webhookKey, "enc:stored-key");
  });

  it("does not carry the old provider's key over to a new provider", async () => {
    const saved = await saveGateway({ id: "g1", provider: "kingdomfunding", publicKey: "pub" }, { id: "g1", provider: "stripe", privateKey: "enc:stored-sk", webhookKey: "enc:whsec_1", productId: "prod_1" });
    assert.equal(saved.privateKey, "");
    assert.equal(saved.webhookKey, "");
  });

  it("uses a newly typed key and makes a product for it", async () => {
    const saved = await saveGateway({ id: "g1", provider: "stripe", publicKey: "pk", privateKey: "new-sk" }, { id: "g1", provider: "stripe", privateKey: "enc:stored-sk", productId: "prod_1" });
    assert.equal(saved.privateKey, "enc:new-sk");
    assert.equal(saved.productId, "prod_new");
  });
});

describe("GatewayController keeps stored keys it is not given", () => {
  const stored: Gateway = { id: "g1", churchId: "CHU1", provider: "kingdomfunding", privateKey: "enc:stored-priv", webhookKey: "enc:stored-key" };
  const make = () => {
    const controller = new GatewayController();
    const save = mock.fn(async (g: Gateway) => g);
    const au = { churchId: "CHU1", checkAccess: () => true };
    Object.assign(controller, {
      repos: { gateway: { save, load: async () => stored, loadAll: async () => [stored], convertToModel: (_c: string, g: Gateway) => g, convertAllToModel: (_c: string, g: Gateway[]) => g } },
      actionWrapper: (_req: express.Request, _res: express.Response, action: (a: typeof au) => unknown) => action(au),
      validateProviderSettings: (_p: string, s: unknown) => s
    });
    return { controller, save };
  };

  it("when a POST without an id replaces the provider's gateway", async () => {
    const { controller, save } = make();
    await controller.save({ body: [{ provider: "KingdomFunding", publicKey: "pub" }], hostname: "localhost" } as express.Request, {} as express.Response);
    assert.equal(save.mock.calls[0].arguments[0].privateKey, "enc:stored-priv");
    assert.equal(save.mock.calls[0].arguments[0].webhookKey, "enc:stored-key");
  });

  it("when a PATCH sends them blank, but not for a different provider", async () => {
    const { controller, save } = make();
    const patch = (body: Partial<Gateway>) => controller.update("g1", { body } as never, {} as express.Response);
    await patch({ privateKey: "", webhookKey: "" });
    await patch({ provider: "stripe", privateKey: "new-sk", webhookKey: "" });
    assert.deepEqual(save.mock.calls.map((c) => [c.arguments[0].privateKey, c.arguments[0].webhookKey]), [["enc:stored-priv", "enc:stored-key"], ["enc:new-sk", ""]]);
  });

  it("and tells the administrators what was stored before", async () => {
    notify.mock.resetCalls();
    const { controller, save } = make();
    await controller.update("g1", { body: { publicKey: "new-pub" } } as never, {} as express.Response);
    const [churchId, , before, after] = notify.mock.calls[0].arguments;
    assert.equal(churchId, "CHU1");
    assert.equal(before, stored);
    assert.equal(after, save.mock.calls[0].arguments[0]);
  });
});
