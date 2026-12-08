import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import { assertCalledWith, assertCalledWithMatching, callArgs } from "../../../../__tests__/assertHelpers.js";
import type { NotificationPreference } from "../../models/index.js";

const loadIdsByMobileDigits = mock.fn<(c: string, d: string) => Promise<string[]>>();
const updateSmsOptedOut = mock.fn<(c: string, p: string, v: boolean) => Promise<unknown>>();
const loadByPersonId = mock.fn<(c: string, p: string) => Promise<NotificationPreference | undefined>>();
const savePref = mock.fn<(p: NotificationPreference) => Promise<NotificationPreference>>();
mock.module("../../../../shared/helpers/Environment.js", { exports: { Environment: { jwtSecret: "test-secret", messagingApi: "https://api.test/messaging" } } });
mock.module("../../../../shared/infrastructure/RepoManager.js", {
  exports: {
    RepoManager: {
      getRepos: async (name: string) => name === "membership"
        ? { person: { loadIdsByMobileDigits, updateSmsOptedOut } }
        : { notificationPreference: { loadByPersonId, save: savePref } }
    }
  }
});

const { SmsOptOutHelper } = await import("../SmsOptOutHelper.js");

describe("SmsOptOutHelper", () => {
  beforeEach(() => { updateSmsOptedOut.mock.resetCalls(); savePref.mock.resetCalls(); });

  it("signs the inbound URL per church and rejects other tokens", () => {
    const url = SmsOptOutHelper.inboundUrl("CH1");
    const token = url.split("/").pop();
    assert.equal(url, `https://api.test/messaging/texting/inbound/CH1/${token}`);
    assert.equal(SmsOptOutHelper.verify("CH1", token), true);
    assert.equal(SmsOptOutHelper.verify("CH2", token), false);
    assert.equal(SmsOptOutHelper.verify("CH1", "nope"), false);
    assert.equal(SmsOptOutHelper.verify("CH1", undefined), false);
  });

  it("recognizes carrier opt-out words only as the whole reply", () => {
    ["STOP", "stop", " Stop. ", "UNSUBSCRIBE", "cancel", "Quit", "STOPALL"].forEach((t) => assert.equal(SmsOptOutHelper.isStop(t), true));
    ["don't stop", "Yes", "", "STOP by later"].forEach((t) => assert.equal(SmsOptOutHelper.isStop(t), false));
  });

  it("reads sender and text from form and JSON webhook shapes", () => {
    assert.deepEqual(SmsOptOutHelper.parse({ From: "+15550101000", Body: "STOP" }), { from: "+15550101000", text: "STOP" });
    assert.deepEqual(SmsOptOutHelper.parse({ data: { subscriber: { mobile_number: "5550101000" }, text: "stop" } }), { from: "5550101000", text: "stop" });
    assert.deepEqual(SmsOptOutHelper.parse({ from: "5550101000", message: "Stop" }), { from: "5550101000", text: "Stop" });
  });

  it("recognizes START and UNSTOP as opt-in replies", () => {
    ["START", " start ", "Unstop"].forEach((t) => assert.equal(SmsOptOutHelper.isStart(t), true));
    ["STOP", "start over", ""].forEach((t) => assert.equal(SmsOptOutHelper.isStart(t), false));
  });

  it("opts out every matching person and turns their text reminders off", async () => {
    loadIdsByMobileDigits.mock.mockImplementation(async () => ["P1", "P2"]);
    loadByPersonId.mock.mockImplementation(async (_c: string, id: string) => (id === "P1" ? { id: "N1", churchId: "CH1", personId: "P1", allowSms: true } : undefined));
    assert.equal(await SmsOptOutHelper.optOut("CH1", "+1 (555) 010-1000"), 2);
    assertCalledWith(loadIdsByMobileDigits, "CH1", "15550101000");
    assert.deepEqual(callArgs(updateSmsOptedOut), [["CH1", "P1", true], ["CH1", "P2", true]]);
    assertCalledWithMatching(savePref, { id: "N1", allowSms: false });
    assert.equal(savePref.mock.callCount(), 1);
  });

  it("lets START clear the text opt-out without turning reminders back on", async () => {
    loadIdsByMobileDigits.mock.mockImplementation(async () => ["P1"]);
    assert.equal(await SmsOptOutHelper.optIn("CH1", "555-010-1000"), 1);
    assert.deepEqual(callArgs(updateSmsOptedOut), [["CH1", "P1", false]]);
    assert.equal(savePref.mock.callCount(), 0);
  });
});
