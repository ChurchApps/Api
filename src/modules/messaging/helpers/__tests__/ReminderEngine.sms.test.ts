// Text reminder channel: opt-in (allowSms), skips opted-out people and missing numbers, sends through the church's provider.
import assert from "node:assert/strict";
import { before, beforeEach, describe, it, mock } from "node:test";
import { assertCalledWith } from "../../../../__tests__/assertHelpers.js";
import type { NotificationHelper } from "../NotificationHelper.js";
import type { ChildParent } from "../../../../shared/modules/MembershipModuleGateway.js";
import type { MessagingModuleGateway } from "../../../../shared/modules/MessagingModuleGateway.js";
import type { Repos } from "../../repositories/index.js";
import type { NotificationPreference, NotificationPreferenceOverride, ReminderOccurrence, ReminderSentLog } from "../../models/index.js";
import type { ForeignPersonRow, ForeignPlanRow } from "../ForeignRepos.js";
import type { ReminderAdapter, ReminderOccurrenceInfo } from "../ReminderAdapter.js";

// Only the repos and methods a test touches exist; the rest of Repos is never reached. Mocks keep each
// method's parameters but return plain fixtures, so only the parameter lists are checked.
type MockedMethods<T> = { [M in keyof T]?: T[M] extends (...args: infer A) => unknown ? (...args: A) => unknown : T[M] };
type RepoMocks = { [K in keyof Repos]?: MockedMethods<Repos[K]> };
const asRepos = (mocks: RepoMocks) => mocks as Repos;

// beforeEach recreates these (Jest's mockReset); the module mocks read the current ones through wrappers.
let createNotificationsMock = mock.fn<typeof NotificationHelper.createNotifications>();
let sendPersonTextMock = mock.fn<MessagingModuleGateway["sendPersonText"]>();
const people: Record<string, ForeignPersonRow> = {
  P1: { id: "P1", firstName: "Donald", lastName: "Clark", mobilePhone: "555-0101", smsOptedOut: false },
  P2: { id: "P2", firstName: "Carol", lastName: "Clark", mobilePhone: "555-0102", smsOptedOut: true },
  P3: { id: "P3", firstName: "Sam", lastName: "Smith", mobilePhone: "", smsOptedOut: false },
  P4: { id: "P4", firstName: "Pat", lastName: "Jones", mobilePhone: "555-0104", smsOptedOut: false }
};
mock.module("../NotificationHelper.js", { exports: { NotificationHelper: { createNotifications: (...a: Parameters<typeof NotificationHelper.createNotifications>) => createNotificationsMock(...a) } } });
let parents: Partial<ChildParent>[] = [];
mock.module("../../../../shared/modules/MembershipModuleGateway.js", {
  exports: {
    getMembershipModuleGateway: () => ({
      loadChurch: async () => ({ name: "Grace Church", timeZone: "UTC" }),
      loadPerson: async (_c: string, id: string) => people[id] || null,
      loadParents: async () => parents
    })
  }
});
mock.module("../../../../shared/modules/MessagingModuleGateway.js", { exports: { getMessagingModuleGateway: () => ({ sendPersonText: (...a: Parameters<MessagingModuleGateway["sendPersonText"]>) => sendPersonTextMock(...a) }) } });

const { ReminderEngine } = await import("../ReminderEngine.js");
const { ReminderAdapterRegistry } = await import("../ReminderAdapter.js");

const adapter: ReminderAdapter<ForeignPlanRow> = {
  entityType: "smsplan",
  category: "serving_schedule",
  contentType: "assignment",
  loadEntity: mock.fn(async () => ({ id: "PL1", name: "Sunday Service" })),
  getOccurrences: mock.fn(async (): Promise<ReminderOccurrenceInfo[]> => []),
  loadRecipients: mock.fn(async () => [{ personId: "P1" }, { personId: "P2" }, { personId: "P3" }, { personId: "P4" }]),
  link: () => "/x",
  renderMessage: (entity) => `Reminder: you're serving at ${entity.name}`
};

const occ: ReminderOccurrence = { id: "O1", churchId: "CH1", definitionId: "D1", entityType: "smsplan", entityId: "PL1", category: "serving_schedule", message: null, occLocalISO: "2026-12-25T10:00:00" };

function buildRepos(channels: string) {
  return {
    reminderOccurrence: {
      loadDue: mock.fn(async () => [occ]),
      claim: mock.fn(async () => true),
      markSent: mock.fn(async () => {}),
      markCancelled: mock.fn(async () => {}),
      markFailed: mock.fn(async () => {}),
      markRetry: mock.fn(async () => {})
    },
    reminderDefinition: { load: mock.fn(async () => ({ id: "D1", enabled: true, channels })) },
    reminderSentLog: { loadPersonIdsForOccurrence: mock.fn(async (): Promise<string[]> => []), insertIgnore: mock.fn<(row: ReminderSentLog) => Promise<void>>(async () => {}) },
    // P4 never turned texts on; everyone else did.
    notificationPreference: { loadByPersonIds: mock.fn(async (): Promise<NotificationPreference[]> => ["P1", "P2", "P3"].map((personId) => ({ churchId: "CH1", personId, allowSms: true, allowPush: true }))) },
    notificationPreferenceOverride: { loadByPersonIds: mock.fn(async (): Promise<NotificationPreferenceOverride[]> => []) }
  };
}

const smsRows = (repos: ReturnType<typeof buildRepos>) => repos.reminderSentLog.insertIgnore.mock.calls.map((c) => c.arguments[0]).filter((r) => r.channel === "sms");

before(() => ReminderAdapterRegistry.register(adapter));
beforeEach(() => {
  createNotificationsMock = mock.fn<typeof NotificationHelper.createNotifications>(async () => []);
  sendPersonTextMock = mock.fn<MessagingModuleGateway["sendPersonText"]>(async () => ({ ok: true }));
});

describe("ReminderEngine texts to parents", () => {
  it("texts a child's parent, and a child on the parent's number only through the parent", async () => {
    parents = [{ childId: "P1", childName: "Emma", childMobilePhone: "(555) 0101", personId: "P3", mobilePhone: "555-0101" }];
    people.P3 = { ...people.P3, mobilePhone: "555-0101" };
    try {
      const repos = buildRepos("push,sms");
      ReminderEngine.init(asRepos(repos));
      await ReminderEngine.scan();
      assert.equal(createNotificationsMock.mock.calls[0].arguments[7].includeParents, true);
      const texts = sendPersonTextMock.mock.calls.map((c) => [c.arguments[1], c.arguments[3]]);
      assert.equal(texts.some(([id]) => id === "P1"), false);
      assert.ok(texts.some(([id, body]) => id === "P3" && String(body).startsWith("Grace Church: For Emma: Reminder")));
      const keys = smsRows(repos).map((r) => r.idempotencyKey);
      assert.equal(new Set(keys).size, keys.length);
    } finally {
      parents = [];
      people.P3 = { ...people.P3, mobilePhone: "" };
    }
  });
});

describe("ReminderEngine.scan text channel", () => {
  it("texts only opted-in people with a number who have not opted out", async () => {
    const repos = buildRepos("push,sms");
    ReminderEngine.init(asRepos(repos));
    await ReminderEngine.scan();

    assert.equal(sendPersonTextMock.mock.callCount(), 1);
    const [churchId, personId, recipient, body, churchName, , purpose] = sendPersonTextMock.mock.calls[0].arguments;
    assert.equal(purpose, "notice");
    assert.deepEqual([churchId, personId, recipient.phoneNumber, churchName], ["CH1", "P1", "555-0101", "Grace Church"]);
    assert.equal(body, "Grace Church: Reminder: you're serving at Sunday Service Reply STOP to opt out.");

    const rows = smsRows(repos);
    const byPerson = Object.fromEntries(rows.map((r) => [r.personId, `${r.status}:${r.reason || ""}`]));
    assert.deepEqual(byPerson, { P1: "sent:", P2: "suppressed:opted_out", P3: "suppressed:no_phone", P4: "suppressed:channel_off" });
    assert.equal(new Set(rows.map((r) => r.idempotencyKey)).size, 4);
  });

  it("sends no texts when the reminder does not include the Text channel", async () => {
    const repos = buildRepos("push,email");
    ReminderEngine.init(asRepos(repos));
    await ReminderEngine.scan();
    assert.equal(sendPersonTextMock.mock.callCount(), 0);
    assert.equal(smsRows(repos).length, 0);
  });

  it("stops texting once the church has no provider", async () => {
    sendPersonTextMock.mock.mockImplementation(async () => ({ ok: false, reason: "no_provider" }));
    const repos = buildRepos("sms");
    repos.notificationPreference.loadByPersonIds = mock.fn(async (): Promise<NotificationPreference[]> => ["P1", "P4"].map((personId) => ({ churchId: "CH1", personId, allowSms: true })));
    ReminderEngine.init(asRepos(repos));
    await ReminderEngine.scan();
    assert.equal(sendPersonTextMock.mock.callCount(), 1);
    assert.deepEqual(smsRows(repos).filter((r) => r.reason === "no_provider").map((r) => r.personId), ["P1", "P4"]);
    assertCalledWith(repos.reminderOccurrence.markSent, "O1", 4);
  });
});

describe("ReminderEngine text counts", () => {
  const sendNowDef = { id: "D1", churchId: "CH1", entityType: "smsplan", entityId: "PL1", category: "serving_schedule", offsets: "1440", sendLocalTime: "09:00:00", timeZone: "UTC", enabled: true };
  function sendNowRepos(channels: string) {
    const repos = buildRepos(channels);
    Object.assign(repos.reminderOccurrence, { upsert: mock.fn(async () => {}), loadByKey: mock.fn(async () => occ) });
    return repos;
  }

  it("Send now reports recipients, texts sent and texts skipped", async () => {
    ReminderEngine.init(asRepos(sendNowRepos("push,sms")));
    assert.deepEqual(await ReminderEngine.sendNow({ ...sendNowDef, channels: "push,sms" }), { recipients: 4, textsSent: 1, textsSkipped: 3 });
  });

  it("counts a provider failure as skipped", async () => {
    sendPersonTextMock.mock.mockImplementation(async () => ({ ok: false, reason: "provider_error" }));
    ReminderEngine.init(asRepos(sendNowRepos("sms")));
    assert.deepEqual(await ReminderEngine.sendNow({ ...sendNowDef, channels: "sms" }), { recipients: 4, textsSent: 0, textsSkipped: 4 });
  });

  it("reports zero texts when the reminder has no Text channel", async () => {
    ReminderEngine.init(asRepos(sendNowRepos("push")));
    assert.deepEqual(await ReminderEngine.sendNow({ ...sendNowDef, channels: "push" }), { recipients: 4, textsSent: 0, textsSkipped: 0 });
  });

  it("scan still returns the recipient count as sent", async () => {
    ReminderEngine.init(asRepos(buildRepos("push,sms")));
    assert.deepEqual(await ReminderEngine.scan(), { processed: 1, sent: 4 });
  });
});

describe("ReminderEngine.smsBody", () => {
  it("fits one 160-character segment with the opt-out line", () => {
    const body = ReminderEngine.smsBody("Grace Church", "x".repeat(400));
    assert.ok(body.length <= 160);
    assert.equal(body.startsWith("Grace Church: "), true);
    assert.equal(body.endsWith(" Reply STOP to opt out."), true);
  });
});
