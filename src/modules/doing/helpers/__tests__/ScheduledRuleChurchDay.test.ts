import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import type { Repos } from "../../repositories/Repos.js";
import type { WorkflowTrigger } from "../../models/index.js";
const mockLoadPeople = mock.fn();
const mockLoadChurch = mock.fn();
const mockGetPeopleIds = mock.fn();
mock.module("../../../../shared/modules/index.js", { exports: { getMembershipModuleGateway: () => ({ loadPeople: mockLoadPeople, loadChurch: mockLoadChurch }), getGivingModuleGateway: undefined } });
mock.module("../../../../shared/infrastructure/index.js", { exports: { RepoManager: { getRepos: mock.fn() } } });
const getDb = mock.fn();
mock.module("../../db/index.js", { exports: { getDb, withDoingConnection: mock.fn() } });
mock.module("@churchapps/apihelper", { exports: { DateHelper: {}, UniqueIdHelper: { shortId: () => "gen" } } });
mock.module("../WorkflowHelper.js", { exports: { WorkflowHelper: {} } });
mock.module("../EventTriggerHelper.js", { exports: { EventTriggerHelper: {} } });
mock.module("../ConjunctionHelper.js", { exports: { ConjunctionHelper: { getPeopleIdsForTrigger: (...args: unknown[]) => mockGetPeopleIds(...args) } } });

const { ExecutionHelper } = await import("../ExecutionHelper.js");
const { RuleEngine } = await import("../RuleEngine.js");
const { TaskRepo } = await import("../../repositories/TaskRepo.js");

// jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate"] }): fake Date and timers, starting at the real time.
const useFakeTimers = () => mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });

// Issue #1656: birthday/anniversary rules made cards from Run but not on their own.
// The scheduler must evaluate each church's rules just after its local midnight, and a card
// from the previous period must not block this period's card.

// A tiny in-memory stand-in for the Kysely chain, enough for TaskRepo.loadByTriggerIdContent.
type Row = Record<string, unknown>;
interface FakeChain {
  selectAll: () => FakeChain;
  orderBy: () => FakeChain;
  where: (col: string, op: string, val: unknown) => FakeChain;
  execute: () => Promise<Row[]>;
}
const fakeDb = (rows: Row[]) => {
  const preds: ((r: Row) => boolean)[] = [];
  // Values compared here are Dates or numbers.
  const cmp = (a: unknown, b: unknown) => ((a instanceof Date ? a.getTime() : a) as number) - ((b instanceof Date ? b.getTime() : b) as number);
  const chain: FakeChain = {
    selectAll: () => chain,
    orderBy: () => chain,
    where: (col: string, op: string, val: unknown) => {
      preds.push((r) => {
        switch (op) {
          case "=": return r[col] === val;
          case "in": return (val as unknown[]).includes(r[col]);
          case ">": return cmp(r[col], val) > 0;
          case ">=": return cmp(r[col], val) >= 0;
          default: throw new Error("unsupported op " + op);
        }
      });
      return chain;
    },
    execute: async () => rows.filter((r) => preds.every((p) => p(r)))
  };
  return { selectFrom: () => chain };
};

describe("Scheduled rules use the church's calendar day", () => {
  let started: string[];

  beforeEach(() => {
    useFakeTimers();
    started = [];
    mockGetPeopleIds.mock.mockImplementation(async () => ["p1"]);
    mockLoadChurch.mock.mockImplementation(async () => ({ id: "c1", timeZone: "America/Chicago" }));
    mockLoadPeople.mock.mockImplementation((_c: string, ids: string[]) => Promise.resolve(ids.map((id) => ({ id, displayName: id }))));
    mock.method(ExecutionHelper, "startAndAttempt", async (_t: unknown, subject: { id: string }) => { started.push(subject.id); return undefined; });
  });

  afterEach(() => {
    mock.timers.reset();
    mock.restoreAll();
  });

  const run = async (now: string, recurs: string, cards: { at: string }[]) => {
    mock.timers.setTime(new Date(now).getTime());
    const rows = cards.map((c, i) => ({ id: "t" + i, churchId: "c1", triggerId: "r1", associatedWithType: "person", associatedWithId: "p1", dateCreated: new Date(c.at) }));
    getDb.mock.mockImplementation(() => fakeDb(rows));
    const rule: WorkflowTrigger = { id: "r1", churchId: "c1", workflowId: "w1", triggerKind: "schedule", recurs, oncePerSubject: false };
    return ExecutionHelper.runScheduledRule(rule, { task: new TaskRepo() } as Repos);
  };

  it("a daily rule fires again the next night even though yesterday's card was made a few seconds later in the day", async () => {
    // 00:10 in Chicago; yesterday's nightly run made the card at 00:10:30.
    const result = await run("2026-11-21T06:10:00Z", "daily", [{ at: "2026-11-20T06:10:30Z" }]);
    assert.deepEqual(started, ["p1"]);
    assert.deepEqual(result, { created: 1, skipped: 0 });
  });

  it("a daily rule does not add a second card the same church day", async () => {
    // Run pressed at 2 PM Chicago after the nightly run made the card at 00:10.
    const result = await run("2026-11-21T20:00:00Z", "daily", [{ at: "2026-11-21T06:10:30Z" }]);
    assert.deepEqual(started, []);
    assert.deepEqual(result, { created: 0, skipped: 1 });
  });

  it("a yearly birthday rule fires this year when last year's card was made by Run later in the day", async () => {
    const result = await run("2026-11-21T06:10:00Z", "yearly", [{ at: "2025-11-21T20:00:00Z" }]);
    assert.deepEqual(started, ["p1"]);
    assert.deepEqual(result, { created: 1, skipped: 0 });
  });

  it("a yearly birthday rule does not duplicate when Run is pressed after the nightly card", async () => {
    const result = await run("2026-11-21T20:00:00Z", "yearly", [{ at: "2026-11-21T06:10:30Z" }]);
    assert.deepEqual(started, []);
    assert.deepEqual(result, { created: 0, skipped: 1 });
  });
});

describe("RuleEngine.runScheduled near each church's midnight", () => {
  let ran: string[];
  const repos = Object.assign({} as Repos, { workflowTrigger: { loadScheduledAllChurches: mock.fn() } });

  beforeEach(() => {
    useFakeTimers();
    ran = [];
    repos.workflowTrigger.loadScheduledAllChurches.mock.mockImplementation(async () => [
      { id: "chicago", churchId: "cChicago", workflowId: "w1", triggerKind: "schedule", recurs: "yearly" },
      { id: "london", churchId: "cLondon", workflowId: "w1", triggerKind: "schedule", recurs: "yearly" }
    ]);
    mockLoadChurch.mock.mockImplementation((id: string) => Promise.resolve({ id, timeZone: id === "cChicago" ? "America/Chicago" : "Europe/London" }));
    mock.method(ExecutionHelper, "runScheduledRule", async (rule: WorkflowTrigger) => { ran.push(rule.id); return { created: 1, skipped: 0 }; });
  });

  afterEach(() => {
    mock.timers.reset();
    mock.restoreAll();
  });

  it("does not evaluate a Central church's rules at 11 PM the night before", async () => {
    // 05:00 UTC, the old daily run time, is 23:00 on Nov 20 in Chicago and 05:00 on Nov 21 in London.
    mock.timers.setTime(new Date("2026-11-21T05:00:21Z").getTime());
    await RuleEngine.runScheduled(repos, { nearChurchMidnight: true });
    assert.deepEqual(ran, []);
  });

  it("evaluates each church's rules in the half hour after its own midnight", async () => {
    mock.timers.setTime(new Date("2026-11-21T06:10:00Z").getTime());
    const result = await RuleEngine.runScheduled(repos, { nearChurchMidnight: true });
    assert.deepEqual(ran, ["chicago"]);
    assert.deepEqual(result, { rules: 1, created: 1, skipped: 0 });

    ran = [];
    mock.timers.setTime(new Date("2026-11-21T00:20:00Z").getTime());
    await RuleEngine.runScheduled(repos, { nearChurchMidnight: true });
    assert.deepEqual(ran, ["london"]);
  });
});
