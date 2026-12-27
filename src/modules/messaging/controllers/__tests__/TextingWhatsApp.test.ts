import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type express from "express";

const loadConfig = mock.fn(async (): Promise<unknown> => ({ providerName: "WhatsApp", apiKey: "t", apiSecret: "w", fromNumber: "p" }));
mock.module("../MessagingBaseController.js", { exports: { MessagingBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../../../shared/helpers/Permissions.js", { exports: { Permissions: { texting: { send: "textingSend" }, settings: { edit: "settingsEdit" } } } });
mock.module("../../../../shared/helpers/Environment.js", { exports: { Environment: { jwtSecret: "test-secret", messagingApi: "https://api.test/messaging" } } });
mock.module("../../helpers/TextingConfigHelper.js", { exports: { TextingConfigHelper: { load: loadConfig } } });
const loadIdsByMobileDigits = mock.fn(async (..._a: string[]) => ["P1"]);
const updateSmsOptedOut = mock.fn(async (..._a: unknown[]) => undefined);
mock.module("../../../../shared/infrastructure/RepoManager.js", {
  exports: {
    RepoManager: {
      getRepos: async (name: string) => name === "membership"
        ? { person: { loadIdsByMobileDigits, updateSmsOptedOut }, church: { load: async () => ({ name: "Grace Church" }) } }
        : { notificationPreference: { loadByPersonId: async () => undefined, save: async () => undefined } }
    }
  }
});
const provider = {
  starters: [{ key: "announcement" }],
  starterLanguages: ["en"],
  getTemplates: mock.fn(async (): Promise<unknown[]> => [{ name: "welcome" }]),
  createStarter: mock.fn(async (..._a: unknown[]): Promise<unknown> => ({ success: true, status: "PENDING" })),
  subscribeWebhooks: mock.fn(async (): Promise<unknown> => ({ success: true })),
  getNumber: mock.fn(async (): Promise<unknown> => ({ status: "PENDING" })),
  registerNumber: mock.fn(async (..._a: unknown[]): Promise<unknown> => ({ success: true }))
};
mock.module("@churchapps/texting", { exports: { getProvider: () => provider, getLocalForms: () => ["8031234567", "08031234567"] } });

const { TextingController } = await import("../TextingController.js");
const { SmsOptOutHelper } = await import("../../helpers/SmsOptOutHelper.js");
const token = SmsOptOutHelper.token("c1");

function makeController(granted = true) {
  const controller = new TextingController();
  const au = { churchId: "c1", personId: "sender", checkAccess: () => granted };
  const run = (_req: unknown, _res: unknown, action: (user: typeof au) => unknown) => action(au);
  Object.assign(controller, { repos: {}, actionWrapper: run, actionWrapperAnon: run });
  return controller;
}
function fakeRes() {
  const out = { code: 0, type: "", body: "" };
  const res = { status: (c: number) => { out.code = c; return res; }, type: (t: string) => { out.type = t; return res; }, send: (b: string) => { out.body = b; return res; } };
  return { res: res as unknown as express.Response, out };
}
const req = (body: unknown, query = {}) => ({ body, query }) as never;
const reply = (text: string) => ({ object: "whatsapp_business_account", entry: [{ changes: [{ value: { messages: [{ from: "2348031234567", text: { body: text } }] } }] }] });

beforeEach(() => { updateSmsOptedOut.mock.resetCalls(); loadIdsByMobileDigits.mock.resetCalls(); });

describe("WhatsApp webhook", () => {
  it("returns Meta's challenge as plain text only for the church's own token", async () => {
    const query = { "hub.mode": "subscribe", "hub.verify_token": token, "hub.challenge": "12345" };
    const good = fakeRes();
    await makeController().verifyInbound("c1", token, req(null, query), good.res);
    assert.deepEqual(good.out, { code: 200, type: "text/plain", body: "12345" });
    for (const [path, q] of [["bad", query], [token, { ...query, "hub.verify_token": "bad" }], [token, { ...query, "hub.mode": "x" }]] as const) {
      const bad = fakeRes();
      await makeController().verifyInbound("c1", path, req(null, q), bad.res);
      assert.deepEqual([bad.out.code, bad.out.body], [403, ""]);
    }
  });

  it("opts out a person saved with a local number", async () => {
    assert.deepEqual(await makeController().inbound("c1", token, req(reply("Stop")), {} as never), { optedOut: 1, optedIn: 0, failed: 0 });
    assert.deepEqual(loadIdsByMobileDigits.mock.calls[0].arguments, ["c1", "2348031234567", "8031234567", "08031234567"]);
    assert.deepEqual(updateSmsOptedOut.mock.calls[0].arguments, ["c1", "P1", true]);
    assert.deepEqual(await makeController().inbound("c1", token, req(reply("START")), {} as never), { optedOut: 0, optedIn: 1, failed: 0 });
    assert.deepEqual(await makeController().inbound("c1", token, req(reply("Amen")), {} as never), { optedOut: 0, optedIn: 0, failed: 0 });
  });

  it("matches an SMS reply only by the number itself, never by a local form", async () => {
    await makeController().inbound("c1", token, req({ From: "+2348031234567", Body: "STOP" }), {} as never);
    await makeController().inbound("c1", token, req({ From: "+2348031234567", Body: "START" }), {} as never);
    for (const call of loadIdsByMobileDigits.mock.calls) assert.deepEqual(call.arguments, ["c1", "2348031234567"]);
  });

  it("refuses a post with the wrong token", async () => {
    assert.equal((await makeController().inbound("c1", "bad", req(reply("STOP")), {} as never) as { status: number }).status, 401);
    assert.equal(updateSmsOptedOut.mock.callCount(), 0);
  });
});

describe("WhatsApp templates", () => {
  it("lists them, and says so when Meta can't be reached", async () => {
    assert.deepEqual(await makeController().getWhatsAppTemplates(req(null), {} as never), { templates: [{ name: "welcome" }], starters: provider.starters, languages: ["en"] });
    provider.getTemplates.mock.mockImplementationOnce(async () => { throw new Error("401"); });
    assert.equal((await makeController().getWhatsAppTemplates(req(null), {} as never) as { error: string }).error, "templates_unavailable");
  });

  it("submits a general template with the church's name and connects replies", async () => {
    const body = { starter: "announcement", language: "en" };
    assert.deepEqual(await makeController().createWhatsAppTemplate(req(body), {} as never), { status: "PENDING" });
    assert.deepEqual(provider.createStarter.mock.calls[0].arguments.slice(1), ["announcement", "Grace Church", "en"]);
    provider.subscribeWebhooks.mock.mockImplementationOnce(async () => ({ success: false, error: "no" }));
    assert.deepEqual(await makeController().createWhatsAppTemplate(req(body), {} as never), { status: "PENDING", webhookError: "no" });
  });

  it("needs the texting permission and a WhatsApp provider", async () => {
    assert.equal((await makeController(false).getWhatsAppTemplates(req(null), {} as never) as { status: number }).status, 401);
    assert.equal((await makeController(false).createWhatsAppTemplate(req({}), {} as never) as { status: number }).status, 401);
    loadConfig.mock.mockImplementationOnce(async () => ({ providerName: "twilio" }));
    assert.equal((await makeController().getWhatsAppTemplates(req(null), {} as never) as { status: number }).status, 400);
  });
});

describe("WhatsApp number", () => {
  it("shows its status, and says so when Meta can't be reached", async () => {
    assert.deepEqual(await makeController().getWhatsAppNumber(req(null), {} as never), { status: "PENDING" });
    provider.getNumber.mock.mockImplementationOnce(async () => { throw new Error("401"); });
    assert.deepEqual(await makeController().getWhatsAppNumber(req(null), {} as never), { error: "number_unavailable" });
  });

  it("registers with the PIN and passes on Meta's refusal", async () => {
    assert.deepEqual(await makeController().registerWhatsAppNumber(req({ pin: "012345" }), {} as never), { success: true });
    assert.equal(provider.registerNumber.mock.calls[0].arguments[1], "012345");
    provider.registerNumber.mock.mockImplementationOnce(async () => ({ success: false, error: "133005: PIN mismatch" }));
    assert.deepEqual(await makeController().registerWhatsAppNumber(req({ pin: "012345" }), {} as never), { obj: { error: "133005: PIN mismatch" }, status: 400 });
  });

  it("needs the texting permission and a WhatsApp provider", async () => {
    provider.registerNumber.mock.resetCalls();
    assert.equal((await makeController(false).getWhatsAppNumber(req(null), {} as never) as { status: number }).status, 401);
    assert.equal((await makeController(false).registerWhatsAppNumber(req({ pin: "012345" }), {} as never) as { status: number }).status, 401);
    loadConfig.mock.mockImplementationOnce(async () => ({ providerName: "twilio" }));
    assert.equal((await makeController().registerWhatsAppNumber(req({ pin: "012345" }), {} as never) as { status: number }).status, 400);
    assert.equal(provider.registerNumber.mock.callCount(), 0);
  });
});
