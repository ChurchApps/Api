// Isolate the engine from the heavy delivery + cross-module deps.
import assert from "node:assert/strict";
import { before, beforeEach, describe, it, mock, type Mock } from "node:test";
import { assertCalledWith, assertObjectContains, callArgs } from "../../../../__tests__/assertHelpers.js";
import type { NotificationHelper } from "../NotificationHelper.js";
import type { Repos } from "../../repositories/index.js";
import type { ReminderDefinition, ReminderOccurrence } from "../../models/index.js";
import type { ReminderAdapter, ReminderEntity, ReminderRecipient } from "../ReminderAdapter.js";

// Only the repos and methods a test touches exist; the rest of Repos is never reached. Mocks keep each
// method's parameters but return plain fixtures, so only the parameter lists are checked.
type MockedMethods<T> = { [M in keyof T]?: T[M] extends (...args: infer A) => unknown ? (...args: A) => unknown : T[M] };
type RepoMocks = { [K in keyof Repos]?: MockedMethods<Repos[K]> };
const asRepos = (mocks: RepoMocks) => mocks as Repos;
// An adapter method that was built with mock.fn.
type AnyMock = Mock<(...args: unknown[]) => unknown>;
const asMock = (fn: unknown) => fn as AnyMock;

// beforeEach recreates this (Jest's mockReset); the module mock reads the current one through a wrapper.
let createNotificationsMock = mock.fn<typeof NotificationHelper.createNotifications>();
mock.module("../NotificationHelper.js", { exports: { NotificationHelper: { createNotifications: (...a: Parameters<typeof NotificationHelper.createNotifications>) => createNotificationsMock(...a) } } });
mock.module("../../../../shared/modules/MembershipModuleGateway.js", { exports: { getMembershipModuleGateway: () => ({ loadChurch: async () => ({ timeZone: "UTC" }) }) } });

const { ReminderEngine } = await import("../ReminderEngine.js");
const { ReminderAdapterRegistry } = await import("../ReminderAdapter.js");

const adapter: ReminderAdapter = {
  entityType: "ev",
  category: "event_reminders",
  contentType: "event",
  loadEntity: mock.fn(async () => ({ id: "E1", title: "Party" })),
  getOccurrences: mock.fn(async () => [{ startLocalDate: "2026-12-25", startLocalISO: "2026-12-25T10:00:00" }]),
  loadRecipients: mock.fn(async () => [{ personId: "P1" }, { personId: "P2" }]),
  link: () => "/x",
  renderMessage: () => "msg",
  buildEmails: mock.fn(async (): Promise<Record<string, { subject: string; html: string }> | null> => null)
};

before(() => ReminderAdapterRegistry.register(adapter));
beforeEach(() => { createNotificationsMock = mock.fn<typeof NotificationHelper.createNotifications>(async () => []); });

describe("ReminderEngine.parseOffsets", () => {
  it("parses, dedups, sorts, clamps, and defaults", () => {
    assert.deepEqual(ReminderEngine.parseOffsets("1440,60,60"), [60, 1440]);
    assert.deepEqual(ReminderEngine.parseOffsets(""), [1440]);
    assert.deepEqual(ReminderEngine.parseOffsets(null), [1440]);
    assert.deepEqual(ReminderEngine.parseOffsets("99999999,-5,0"), [0]); // out-of-range dropped
  });
});

describe("ReminderEngine.expandDefinition", () => {
  const def = {
    id: "D1",
    churchId: "CH1",
    entityType: "ev",
    entityId: "E1",
    category: "event_reminders",
    offsets: "1440,60",
    sendLocalTime: "09:00:00",
    timeZone: "UTC",
    channels: "push,email",
    enabled: true
  };

  it("upserts one row per offset with the right key and fireAt, skipping past ones", async () => {
    const upsert = mock.fn<(o: ReminderOccurrence) => Promise<void>>();
    ReminderEngine.init(asRepos({ reminderOccurrence: { upsert } }));
    const written = await ReminderEngine.expandDefinition(def, new Date("2026-12-01T00:00:00Z"));
    assert.equal(written, 2);
    const keys = upsert.mock.calls.map((c) => c.arguments[0].occurrenceKey);
    assert.ok(keys.includes("D1:2026-12-25T10:00:00:1440"));
    assert.ok(keys.includes("D1:2026-12-25T10:00:00:60"));
    const byKey = Object.fromEntries(upsert.mock.calls.map((c) => [c.arguments[0].occurrenceKey, c.arguments[0].fireAt.toISOString()]));
    assert.equal(byKey["D1:2026-12-25T10:00:00:60"], "2026-12-25T08:00:00.000Z"); // 9am minus 60
    assert.equal(byKey["D1:2026-12-25T10:00:00:1440"], "2026-12-24T09:00:00.000Z"); // day before 9am
  });

  it("skips occurrences whose fireAt is already in the past", async () => {
    const upsert = mock.fn<(o: ReminderOccurrence) => Promise<void>>();
    ReminderEngine.init(asRepos({ reminderOccurrence: { upsert } }));
    const written = await ReminderEngine.expandDefinition(def, new Date("2027-01-01T00:00:00Z"));
    assert.equal(written, 0);
    assert.equal(upsert.mock.callCount(), 0);
  });

  it("does nothing for a disabled definition", async () => {
    const upsert = mock.fn<(o: ReminderOccurrence) => Promise<void>>();
    ReminderEngine.init(asRepos({ reminderOccurrence: { upsert } }));
    assert.equal(await ReminderEngine.expandDefinition({ ...def, enabled: false }, new Date("2026-12-01T00:00:00Z")), 0);
    assert.equal(upsert.mock.callCount(), 0);
  });
});

describe("ReminderEngine.expandDefinition (scope path)", () => {
  type ScopeEntity = ReminderEntity & { localDate?: string };
  const scopeAdapter: ReminderAdapter<ScopeEntity> = {
    entityType: "plsc",
    category: "serving_schedule",
    contentType: "assignment",
    loadEntity: mock.fn(async (): Promise<ScopeEntity | null> => null),
    getOccurrences: mock.fn(async (entity: ScopeEntity) => [{ startLocalDate: entity.localDate, startLocalISO: `${entity.localDate}T10:00:00` }]),
    loadRecipients: mock.fn(async (): Promise<ReminderRecipient[]> => []),
    link: () => "/x",
    loadScopeEntities: mock.fn(async () => [{ id: "PL1", localDate: "2026-12-10" }, { id: "PL2", localDate: "2026-12-12" }])
  };
  before(() => ReminderAdapterRegistry.register(scopeAdapter));

  const scopeDef = {
    id: "SD1",
    churchId: "CH1",
    entityType: "plsc",
    scopeId: "PT1",
    category: "serving_schedule",
    offsets: "1440",
    sendLocalTime: "09:00:00",
    timeZone: "UTC",
    channels: "push,email",
    enabled: true
  };

  it("fans out per scope-entity, namespacing the occurrenceKey by entity id and querying the horizon window", async () => {
    const upsert = mock.fn<(o: ReminderOccurrence) => Promise<void>>();
    ReminderEngine.init(asRepos({ reminderOccurrence: { upsert } }));
    const now = new Date("2026-12-01T00:00:00Z");
    const written = await ReminderEngine.expandDefinition(scopeDef, now);

    assert.equal(written, 2);
    const call = asMock(scopeAdapter.loadScopeEntities).mock.calls[0].arguments;
    assert.equal(call[0], "CH1");
    assert.equal(call[1], "PT1");
    assert.equal(call[2].getTime(), now.getTime());
    assert.equal(call[3].getTime(), now.getTime() + 14 * 24 * 60 * 60000); // HORIZON_DAYS
    const rows = upsert.mock.calls.map((c) => c.arguments[0]);
    assert.deepEqual(rows.map((r) => r.occurrenceKey).sort(), ["SD1:PL1:2026-12-10T10:00:00:1440", "SD1:PL2:2026-12-12T10:00:00:1440"]);
    assert.deepEqual(rows.map((r) => r.entityId).sort(), ["PL1", "PL2"]); // concrete entity id, not null
  });

  it("re-expands idempotently: identical occurrenceKeys across runs", async () => {
    const upsert = mock.fn<(o: ReminderOccurrence) => Promise<void>>();
    ReminderEngine.init(asRepos({ reminderOccurrence: { upsert } }));
    const now = new Date("2026-12-01T00:00:00Z");
    await ReminderEngine.expandDefinition(scopeDef, now);
    const firstKeys = upsert.mock.calls.map((c) => c.arguments[0].occurrenceKey).sort();
    upsert.mock.resetCalls();
    await ReminderEngine.expandDefinition(scopeDef, now);
    const secondKeys = upsert.mock.calls.map((c) => c.arguments[0].occurrenceKey).sort();
    assert.deepEqual(secondKeys, firstKeys);
  });

  it("returns 0 when an entityId-less definition has no scopeId", async () => {
    const upsert = mock.fn<(o: ReminderOccurrence) => Promise<void>>();
    ReminderEngine.init(asRepos({ reminderOccurrence: { upsert } }));
    assert.equal(await ReminderEngine.expandDefinition({ ...scopeDef, scopeId: undefined }, new Date("2026-12-01T00:00:00Z")), 0);
    assert.equal(upsert.mock.callCount(), 0);
  });
});

describe("ReminderEngine.handleBusEvent (plan/task)", () => {
  function busRepos() {
    return {
      reminderDefinition: { loadForEntity: mock.fn(async (): Promise<ReminderDefinition[]> => []), loadForScope: mock.fn(async (): Promise<ReminderDefinition[]> => []) },
      reminderOccurrence: { cancelFuturePendingForDefinition: mock.fn(async () => {}), cancelPendingForEntity: mock.fn(async () => {}), upsert: mock.fn() }
    };
  }

  it("plan.updated re-expands the plan's entity definitions AND its planType scope", async () => {
    const repos = busRepos();
    ReminderEngine.init(asRepos(repos));
    await ReminderEngine.handleBusEvent("CH1", "plan.updated", { id: "PL1", planTypeId: "PT1" });
    assertCalledWith(repos.reminderDefinition.loadForEntity, "CH1", "plan", "PL1");
    assertCalledWith(repos.reminderDefinition.loadForScope, "CH1", "plan", "PT1");
  });

  it("plan.destroyed cancels the plan's pending occurrences", async () => {
    const repos = busRepos();
    ReminderEngine.init(asRepos(repos));
    await ReminderEngine.handleBusEvent("CH1", "plan.destroyed", { id: "PL9" });
    assertCalledWith(repos.reminderOccurrence.cancelPendingForEntity, "CH1", "plan", "PL9");
  });

  it("task.updated re-expands the task's entity definitions", async () => {
    const repos = busRepos();
    ReminderEngine.init(asRepos(repos));
    await ReminderEngine.handleBusEvent("CH1", "task.updated", { id: "TK1" });
    assertCalledWith(repos.reminderDefinition.loadForEntity, "CH1", "task", "TK1");
  });

  it("ignores events with no id", async () => {
    const repos = busRepos();
    ReminderEngine.init(asRepos(repos));
    await ReminderEngine.handleBusEvent("CH1", "plan.updated", {});
    assert.equal(repos.reminderDefinition.loadForEntity.mock.callCount(), 0);
  });
});

describe("ReminderEngine.scan (dispatcher)", () => {
  const occ: ReminderOccurrence & { channels: string } = {
    id: "O1",
    churchId: "CH1",
    definitionId: "D1",
    entityType: "ev",
    entityId: "E1",
    category: "event_reminders",
    channels: "push,email",
    message: null,
    occLocalISO: "2026-12-25T10:00:00"
  };

  function buildRepos(opts: { claim?: boolean; alreadySent?: string[] }) {
    return {
      reminderOccurrence: {
        loadDue: mock.fn(async (): Promise<ReminderOccurrence[]> => [occ]),
        claim: mock.fn(async () => opts.claim ?? true),
        markSent: mock.fn(async () => {}),
        markCancelled: mock.fn(async () => {}),
        markFailed: mock.fn(async () => {}),
        markRetry: mock.fn(async () => {})
      },
      reminderDefinition: { load: mock.fn(async (): Promise<ReminderDefinition | null> => ({ id: "D1", enabled: true, recipientMode: "auto" })) },
      reminderSentLog: {
        loadPersonIdsForOccurrence: mock.fn(async (): Promise<string[]> => opts.alreadySent ?? []),
        insertIgnore: mock.fn(async () => {})
      }
    };
  }

  it("notifies fresh recipients, fences the ledger, and marks the occurrence sent", async () => {
    const repos = buildRepos({});
    ReminderEngine.init(asRepos(repos));
    const result = await ReminderEngine.scan();

    assert.deepEqual(result, { processed: 1, sent: 2 });
    assert.equal(createNotificationsMock.mock.callCount(), 1);
    const args = createNotificationsMock.mock.calls[0].arguments;
    assert.deepEqual(args[0], ["P1", "P2"]); // peopleIds
    assert.equal(args[2], "event"); // adapter.contentType
    assert.equal(args[3], "E1"); // entityId
    assertObjectContains(args[7], { category: "event_reminders", deliveryStartLevel: 1 });
    assert.equal(repos.reminderSentLog.insertIgnore.mock.callCount(), 2);
    assertCalledWith(repos.reminderOccurrence.markSent, "O1", 2);
  });

  it("skips recipients already in the sent ledger (idempotent on retry)", async () => {
    const repos = buildRepos({ alreadySent: ["P1"] });
    ReminderEngine.init(asRepos(repos));
    await ReminderEngine.scan();
    assert.deepEqual(createNotificationsMock.mock.calls[0].arguments[0], ["P2"]);
    assert.equal(repos.reminderSentLog.insertIgnore.mock.callCount(), 1);
  });

  it("does not process an occurrence it fails to claim", async () => {
    const repos = buildRepos({ claim: false });
    ReminderEngine.init(asRepos(repos));
    const result = await ReminderEngine.scan();
    assert.deepEqual(result, { processed: 0, sent: 0 });
    assert.equal(createNotificationsMock.mock.callCount(), 0);
  });

  it("puts a failed occurrence back to pending until the attempt cap, then marks it failed", async () => {
    const repos = buildRepos({});
    repos.reminderDefinition.load = mock.fn(async (): Promise<ReminderDefinition | null> => { throw new Error("db down"); });
    ReminderEngine.init(asRepos(repos));
    await ReminderEngine.scan();
    assertCalledWith(repos.reminderOccurrence.markRetry, "O1", "db down");
    assert.equal(repos.reminderOccurrence.markFailed.mock.callCount(), 0);

    repos.reminderOccurrence.loadDue = mock.fn(async (): Promise<ReminderOccurrence[]> => [{ ...occ, attemptCount: 2 }]);
    await ReminderEngine.scan();
    assertCalledWith(repos.reminderOccurrence.markFailed, "O1", "db down");
  });

  it("cancels an occurrence whose definition is gone/disabled", async () => {
    const repos = buildRepos({});
    repos.reminderDefinition.load = mock.fn(async (): Promise<ReminderDefinition | null> => null);
    ReminderEngine.init(asRepos(repos));
    await ReminderEngine.scan();
    assertCalledWith(repos.reminderOccurrence.markCancelled, "O1");
    assert.equal(createNotificationsMock.mock.callCount(), 0);
  });
});

describe("ReminderEngine.scan channels->email wiring", () => {
  const occ: ReminderOccurrence = {
    id: "O1",
    churchId: "CH1",
    definitionId: "D1",
    entityType: "ev",
    entityId: "E1",
    category: "event_reminders",
    message: null,
    occLocalISO: "2026-12-25T10:00:00"
  };

  function buildRepos(defChannels: string | undefined) {
    return {
      reminderOccurrence: {
        loadDue: mock.fn(async (): Promise<ReminderOccurrence[]> => [occ]),
        claim: mock.fn(async () => true),
        markSent: mock.fn(async () => {}),
        markCancelled: mock.fn(async () => {}),
        markFailed: mock.fn(async () => {})
      },
      reminderDefinition: { load: mock.fn(async () => ({ id: "D1", enabled: true, recipientMode: "auto", channels: defChannels })) },
      reminderSentLog: {
        loadPersonIdsForOccurrence: mock.fn(async (): Promise<string[]> => []),
        insertIgnore: mock.fn(async () => {})
      }
    };
  }

  beforeEach(() => asMock(adapter.buildEmails).mock.resetCalls());

  it("passes emailImmediate + the adapter's buildEmails map when channels include email", async () => {
    const emailMap = { P1: { subject: "S1", html: "<p>H1</p>" }, P2: { subject: "S2", html: "<p>H2</p>" } };
    asMock(adapter.buildEmails).mock.mockImplementationOnce(async () => emailMap);
    const repos = buildRepos("push,email");
    ReminderEngine.init(asRepos(repos));
    await ReminderEngine.scan();

    assert.equal(adapter.buildEmails.mock.callCount(), 1);
    assert.deepEqual(asMock(adapter.buildEmails).mock.calls[0].arguments[2], [{ personId: "P1" }, { personId: "P2" }]);
    const options = createNotificationsMock.mock.calls[0].arguments[7];
    assertObjectContains(options, { category: "event_reminders", deliveryStartLevel: 1, emailImmediate: true, emailByPerson: emailMap });
  });

  it("keeps a send-now row on the email allowance when the timer retries it", async () => {
    const repos = buildRepos("email");
    repos.reminderOccurrence.loadDue.mock.mockImplementation(async () => [{ ...occ, occurrenceKey: "D1:now:1764601200000" }]);
    ReminderEngine.init(asRepos(repos));
    await ReminderEngine.scan();
    assertObjectContains(createNotificationsMock.mock.calls[0].arguments[7], { emailImmediate: true, churchAuthored: true });
  });

  // [category, recipientMode, sent as the church]
  for (const [category, recipientMode, asChurch] of [
    ["serving_schedule", "auto", true],
    ["event_reminders", "registrants", true],
    ["tasks", "assignee", undefined],
    ["serving_schedule", "leaderGaps", undefined]
  ] as const) {
    it(`${asChurch ? "sends" : "does not send"} a scheduled ${category} (${recipientMode}) email as the church, off its email allowance`, async () => {
      const repos = buildRepos("email");
      repos.reminderOccurrence.loadDue.mock.mockImplementation(async () => [{ ...occ, category }]);
      repos.reminderDefinition.load.mock.mockImplementation(async () => ({ id: "D1", enabled: true, recipientMode, channels: "email" }));
      ReminderEngine.init(asRepos(repos));
      await ReminderEngine.scan();
      const options = createNotificationsMock.mock.calls[0].arguments[7];
      assert.deepEqual([options.emailImmediate, options.asChurch, options.churchAuthored], [true, asChurch, undefined]);
    });
  }

  it("leaves options identical to today when channels omit email", async () => {
    const repos = buildRepos("push");
    ReminderEngine.init(asRepos(repos));
    await ReminderEngine.scan();

    assert.equal(adapter.buildEmails.mock.callCount(), 0);
    const options = createNotificationsMock.mock.calls[0].arguments[7];
    assert.deepEqual(options, { category: "event_reminders", deliveryStartLevel: 1 });
  });
});

describe("ReminderEngine.sendNow", () => {
  const def = {
    id: "D1",
    churchId: "CH1",
    entityType: "ev",
    entityId: "E1",
    category: "event_reminders",
    offsets: "1440",
    sendLocalTime: "09:00:00",
    timeZone: "UTC",
    channels: "push",
    message: "Bring snacks",
    enabled: true
  };

  function buildRepos(opts: { claim?: boolean } = {}) {
    const rows: ReminderOccurrence[] = [{ id: "OLD", definitionId: "D1", occurrenceKey: "D1:2026-12-25T10:00:00:1440", status: "pending" }];
    return {
      rows,
      reminderOccurrence: {
        upsert: mock.fn(async (m: ReminderOccurrence) => { rows.push({ ...m, id: "NOW", status: "pending" }); }),
        loadByKey: mock.fn(async (key: string) => rows.find((r) => r.occurrenceKey === key)),
        claim: mock.fn(async () => opts.claim ?? true),
        markSent: mock.fn(async () => {}),
        markCancelled: mock.fn(async () => {}),
        markFailed: mock.fn(async () => {}),
        markRetry: mock.fn(async () => {})
      },
      reminderDefinition: { load: mock.fn(async () => def) },
      reminderSentLog: { loadPersonIdsForOccurrence: mock.fn(async (): Promise<string[]> => []), insertIgnore: mock.fn(async () => {}) }
    };
  }

  it("writes one due-now row for the next occurrence and sends it once to the adapter's recipients", async () => {
    const repos = buildRepos();
    ReminderEngine.init(asRepos(repos));
    const now = new Date("2026-12-01T15:00:00Z");
    const result = await ReminderEngine.sendNow(def, now);

    assert.deepEqual(result, { recipients: 2, textsSent: 0, textsSkipped: 0 });
    assert.equal(repos.reminderOccurrence.upsert.mock.callCount(), 1);
    const row = repos.reminderOccurrence.upsert.mock.calls[0].arguments[0];
    assert.equal(row.occurrenceKey, `D1:now:${now.getTime()}`);
    assert.equal(row.occLocalISO, "2026-12-25T10:00:00");
    assert.equal(row.fireAt.getTime(), now.getTime());
    assert.equal(createNotificationsMock.mock.callCount(), 1);
    assert.deepEqual(createNotificationsMock.mock.calls[0].arguments[0], ["P1", "P2"]);
    assertCalledWith(repos.reminderOccurrence.markSent, "NOW", 2);
  });

  it("falls back to today in the church time zone when the entity has no upcoming occurrence", async () => {
    asMock(adapter.getOccurrences).mock.mockImplementationOnce(async () => []);
    const repos = buildRepos();
    ReminderEngine.init(asRepos(repos));
    await ReminderEngine.sendNow({ ...def, timeZone: "America/Chicago" }, new Date("2026-12-02T03:00:00Z"));
    assert.equal(repos.reminderOccurrence.upsert.mock.calls[0].arguments[0].occLocalISO, "2026-12-01T09:00:00");
  });

  it("rejects a scope definition and a disabled one without touching repos", async () => {
    const repos = buildRepos();
    ReminderEngine.init(asRepos(repos));
    await assert.rejects(ReminderEngine.sendNow({ ...def, entityId: undefined, scopeId: "PT1" }));
    await assert.rejects(ReminderEngine.sendNow({ ...def, enabled: false }));
    assert.equal(repos.reminderOccurrence.upsert.mock.callCount(), 0);
    assert.equal(createNotificationsMock.mock.callCount(), 0);
  });

  it("leaves the scheduled pending rows alone", async () => {
    const repos = buildRepos();
    ReminderEngine.init(asRepos(repos));
    await ReminderEngine.sendNow(def, new Date("2026-12-01T15:00:00Z"));
    assert.equal(repos.rows.find((r) => r.id === "OLD").status, "pending");
    assert.ok(!callArgs(repos.reminderOccurrence.claim).some((a) => a.length === 1 && a[0] === "OLD"));
  });

  it("draws an emailed send-now on the church's email allowance", async () => {
    const repos = buildRepos();
    repos.reminderDefinition.load.mock.mockImplementation(async () => ({ ...def, channels: "push,email" }));
    ReminderEngine.init(asRepos(repos));
    await ReminderEngine.sendNow({ ...def, channels: "push,email" }, new Date("2026-12-01T15:00:00Z"));
    assertObjectContains(createNotificationsMock.mock.calls[0].arguments[7], { emailImmediate: true, churchAuthored: true });
  });

  it("leaves a push-only send-now off the email allowance", async () => {
    const repos = buildRepos();
    ReminderEngine.init(asRepos(repos));
    await ReminderEngine.sendNow(def, new Date("2026-12-01T15:00:00Z"));
    assert.equal(createNotificationsMock.mock.calls[0].arguments[7].churchAuthored, undefined);
  });

  it("returns 0 when the timer already claimed the row", async () => {
    const repos = buildRepos({ claim: false });
    ReminderEngine.init(asRepos(repos));
    assert.deepEqual(await ReminderEngine.sendNow(def, new Date("2026-12-01T15:00:00Z")), { recipients: 0, textsSent: 0, textsSkipped: 0 });
    assert.equal(createNotificationsMock.mock.callCount(), 0);
  });
});
