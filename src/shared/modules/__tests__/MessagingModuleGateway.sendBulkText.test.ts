import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";

const RepoManager = { getRepos: mock.fn(async (): Promise<unknown> => undefined) };
mock.module("../../infrastructure/RepoManager.js", { exports: { RepoManager } });
mock.module("../../../modules/messaging/helpers/MergeFieldHelper.js", { exports: { MergeFieldHelper: { resolve: (s: string) => s } } });
mock.module("../../../modules/messaging/helpers/NotificationHelper.js", { exports: { NotificationHelper: { createNotifications: mock.fn() } } });
// EnvironmentBase is needed because sendBulkText dynamically imports TextingConfigHelper -> Environment.
// AwsHelper: Jest gave undefined for names the factory left out (SsmParameters imports it); ESM needs it to exist.
mock.module("@churchapps/apihelper", { exports: { EncryptionHelper: { decrypt: (x: string) => x }, EnvironmentBase: class {}, AwsHelper: undefined } });

type SendResult = { success: boolean; error?: string };
const provider = { sendBulk: mock.fn(async (_c: unknown, _phones: string[]): Promise<SendResult[]> => undefined), capabilities: {} };
mock.module("@churchapps/texting", { exports: { getProvider: () => provider } });

const { getMessagingModuleGateway } = await import("../MessagingModuleGateway.js");

function fakeRepos(opts: { providers?: Record<string, unknown>[] } = {}) {
  return {
    textingProvider: {
      loadByChurchId: mock.fn(async () => opts.providers ?? [{ provider: "clearstream", enabled: true, apiKey: "k", apiSecret: "s", fromNumber: "+1" }]),
      convertAllToModel: (rows: unknown[]) => rows
    },
    sentText: { save: mock.fn(async (m: Record<string, unknown>) => { m.id = "st1"; return m; }) },
    deliveryLog: { save: mock.fn(async (m: Record<string, unknown>) => m) }
  };
}

beforeEach(() => {
  // mockReset: forget calls and implementations.
  provider.sendBulk = mock.fn(async (_c: unknown, _phones: string[]): Promise<SendResult[]> => undefined);
});

describe("MessagingModuleGateway.sendBulkText", () => {
  it("resolves recipients, records SentText + per-recipient DeliveryLog", async () => {
    const repos = fakeRepos();
    RepoManager.getRepos.mock.mockImplementation(async () => repos);
    provider.sendBulk.mock.mockImplementation(async () => [{ success: true }, { success: true }]);

    const result = await getMessagingModuleGateway().sendBulkText("c1", [
      { personId: "p1", phoneNumber: "+15550001" },
      { personId: "p2", phoneNumber: "+15550002" }
    ], "Come to the nursery");

    assert.deepEqual(provider.sendBulk.mock.calls[0].arguments[1], ["+15550001", "+15550002"]);
    assert.ok(repos.sentText.save.mock.callCount() > 0);
    assert.equal(repos.sentText.save.mock.calls[0].arguments[0].recipientCount, 2);
    assert.equal(repos.sentText.save.mock.calls[0].arguments[0].successCount, 2);
    assert.equal(repos.deliveryLog.save.mock.callCount(), 2);
    assert.deepEqual(result, { ok: true, sent: 2, failed: 0 });
  });

  it("counts failures from the provider results", async () => {
    const repos = fakeRepos();
    RepoManager.getRepos.mock.mockImplementation(async () => repos);
    provider.sendBulk.mock.mockImplementation(async () => [{ success: true }, { success: false, error: "bad number" }]);

    const result = await getMessagingModuleGateway().sendBulkText("c1", [
      { personId: "p1", phoneNumber: "+1" },
      { personId: "p2", phoneNumber: "+2" }
    ], "msg");
    assert.equal(result.sent, 1);
    assert.equal(result.failed, 1);
  });

  it("returns no_provider (and never dispatches) when no provider is configured", async () => {
    const repos = fakeRepos({ providers: [] });
    RepoManager.getRepos.mock.mockImplementation(async () => repos);

    const result = await getMessagingModuleGateway().sendBulkText("c1", [{ phoneNumber: "+1" }], "msg");
    assert.deepEqual(result, { ok: false, reason: "no_provider" });
    assert.equal(provider.sendBulk.mock.callCount(), 0);
  });

  it("caps at 500 recipients", async () => {
    const repos = fakeRepos();
    RepoManager.getRepos.mock.mockImplementation(async () => repos);
    provider.sendBulk.mock.mockImplementation(async (_c: unknown, phones: string[]) => phones.map(() => ({ success: true })));

    const recipients = Array.from({ length: 600 }, (_, i) => ({ phoneNumber: "+" + i }));
    await getMessagingModuleGateway().sendBulkText("c1", recipients, "msg");
    assert.equal(provider.sendBulk.mock.calls[0].arguments[1].length, 500);
  });
});
