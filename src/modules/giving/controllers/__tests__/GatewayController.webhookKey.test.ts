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
mock.module("../../../../shared/infrastructure/index.js", { exports: { BaseController: class {} } });
mock.module("../../../../shared/infrastructure/RepoManager.js", { exports: { RepoManager: { getRepos: mock.fn(async () => ({ setting: { loadMulipleChurches: async (): Promise<unknown[]> => [] } })) } } });
mock.module("../../../../shared/helpers/ExchangeRateHelper.js", { exports: { ExchangeRateHelper: { getRateTable: mock.fn() } } });
mock.module("../../../../shared/helpers/GatewayService.js", { exports: { GatewayService: { createProduct: mock.fn(async (): Promise<null> => null), deleteWebhooks: mock.fn(async () => undefined), createWebhook: (...args: unknown[]) => createWebhook(...args) } } });
mock.module("@churchapps/apihelper", { exports: { EncryptionHelper: { encrypt: (v: string) => "enc:" + v } } });
mock.module("../../../../shared/helpers/Permissions.js", { exports: { Permissions: { settings: { edit: "settingsEdit" } } } });
mock.module("../../repositories/index.js", { exports: {} });
mock.module("../../models/index.js", { exports: {} });

const { GatewayController } = await import("../GatewayController.js");

const saveGateway = async (gateway: Gateway, existing?: Partial<Gateway>) => {
  const controller = new GatewayController();
  const save = mock.fn(async (g: Gateway) => g);
  const au = { churchId: "CHU1", checkAccess: () => true };
  Object.assign(controller, {
    repos: { gateway: { save, load: mock.fn(async () => existing ?? null), convertAllToModel: (_c: string, rows: Gateway[]) => rows } },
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
