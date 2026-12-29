import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type { Gateway } from "../../models/index.js";

const send = mock.fn(async (..._args: unknown[]): Promise<void> => undefined);
const membership = { loadSettingsAdminEmails: mock.fn(async () => ["ann@example.org", "ben@example.org"]), loadChurch: async () => ({ name: "Grace <Church>" }) };
mock.module("@churchapps/apihelper", { exports: { EncryptionHelper: { decrypt: (v: string) => v.split(":").pop() } } });
mock.module("../../../../shared/helpers/Environment.js", { exports: { Environment: { b1AdminRoot: "https://admin.example.org" } } });
mock.module("../../../../shared/helpers/TransactionalEmailHelper.js", { exports: { TransactionalEmailHelper: { fromAddress: () => "from", sendTransactional: send } } });
mock.module("../../../../shared/modules/index.js", { exports: { getMembershipModuleGateway: () => membership } });
const { GatewayAlertHelper } = await import("../GatewayAlertHelper.js");

const stored: Gateway = { id: "g1", provider: "stripe", publicKey: "pk", privateKey: "a:sk", webhookKey: "a:wh", payFees: false, currency: "USD", settings: { a: 1, b: 2 }, environment: null };

describe("GatewayAlertHelper", () => {
  beforeEach(() => { send.mock.resetCalls(); send.mock.mockImplementation(async () => undefined); });

  it("is quiet when a save changes nothing about where gifts go", async () => {
    await GatewayAlertHelper.notify("c1", "x@example.org", stored, { ...stored, provider: "Stripe", privateKey: "b:sk", webhookKey: "b:new", payFees: true, currency: "cad", settings: { b: 2, a: 1 }, environment: "production" });
    assert.equal(send.mock.callCount(), 0);
  });

  it("compares settings the database returned as text", () => {
    const row = { ...stored, settings: "{\"b\": 2, \"a\": 1}" } as unknown as Gateway;
    assert.deepEqual(GatewayAlertHelper.describe(row, stored), []);
    assert.equal(GatewayAlertHelper.describe(row, { ...stored, settings: { a: 9 } }).length, 1);
  });

  for (const [label, change, text] of [
    ["the provider", { provider: "kingdomfunding" }, /from stripe to kingdomfunding/],
    ["the public key", { publicKey: "other" }, /different account/],
    ["the secret key", { privateKey: "a:other" }, /different account/],
    ["the mode", { environment: "sandbox" }, /from production to sandbox/],
    ["provider settings", { settings: { a: 9 } }, /settings changed/]
  ] as const) {
    it("emails every administrator when " + label + " changes, without the keys", async () => {
      await GatewayAlertHelper.notify("c1", "x@example.org", stored, { ...stored, ...change });
      assert.deepEqual(send.mock.calls.map((c) => c.arguments[1]), ["ann@example.org", "ben@example.org"]);
      const body = send.mock.calls[0].arguments[5] as string;
      assert.match(body, text);
      assert.match(body, /x@example\.org/);
      assert.match(body, /Grace &lt;Church&gt;/);
      assert.doesNotMatch(body, /a:sk|a:other/);
    });
  }

  it("covers setting giving up and removing it", () => {
    assert.match(GatewayAlertHelper.describe(null, stored)[0], /set up with stripe/);
    assert.match(GatewayAlertHelper.describe(stored, null)[0], /stripe was removed/);
    assert.deepEqual(GatewayAlertHelper.describe(null, null), []);
  });

  it("still reaches the others, and never throws, when one email fails", async () => {
    send.mock.mockImplementationOnce(async () => { throw new Error("mail down"); });
    await GatewayAlertHelper.notify("c1", undefined, stored, null);
    assert.equal(send.mock.callCount(), 2);
  });
});
