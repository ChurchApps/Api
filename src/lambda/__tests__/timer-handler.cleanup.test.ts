import { beforeEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import type { ScheduledEvent, Context } from "aws-lambda";

// Conversation cleanup moved off the request path (ConversationRepo.save) onto the 30-minute timer.
const cleanup = mock.fn(async () => undefined);
const jobNames: string[] = [];

mock.module("../../shared/helpers/Environment.js", { exports: { Environment: { currentEnvironment: "test", init: mock.fn() } } });
mock.module("../../shared/helpers/JobRunHelper.js", { exports: { JobRunHelper: { run: mock.fn(async (name: string, fn: () => Promise<unknown>) => { jobNames.push(name); if (name === "conversationCleanup") await fn(); }) } } });
mock.module("../../modules/messaging/helpers/NotificationHelper.js", { exports: { NotificationHelper: { init: mock.fn() } } });
mock.module("../../modules/messaging/index.js", { exports: { initializeNotificationDelivery: mock.fn() } });
mock.module("../../modules/bridge/helpers/AutomationHelper.js", { exports: { AutomationHelper: {} } });
const deadlines: number[] = [];
mock.module("../../shared/infrastructure/demo/tenantJobs.js", {
  exports: {
    claimForRun: async () => true,
    runTenantJob: async (fn: () => Promise<unknown>) => fn(),
    scanDeadlineAt: () => undefined,
    runWebhookSweep: async (_ms: number, fn: () => Promise<void>) => fn(),
    withScanDeadline: async (deadline: number, fn: () => Promise<unknown>) => { deadlines.push(deadline); return fn(); }
  }
});
mock.module("../../shared/infrastructure/demo/nightlyIndex.js", { exports: { indexNightlyWork: async () => undefined, nightlyScans: [] } });
mock.module("../../shared/infrastructure/RepoManager.js", { exports: { RepoManager: { getRepos: mock.fn(async () => ({ conversation: { cleanup } })) } } });

const { handle30MinTimer, isSaturdaySomewhere, jobClock } = await import("../timer-handler.js");

describe("jobClock", () => {
  it("shares the time left, after the reserve, among the scans still to run", async () => {
    let remaining = 100000;
    const clock = jobClock({ getRemainingTimeInMillis: () => remaining } as Context, 2, 20000);
    const now = mock.method(Date, "now", () => 1000);
    await clock(async () => undefined);
    remaining = 70000;
    await clock(async () => undefined);
    now.mock.restore();
    // (100000 - 20000) / 2 for the first scan, then all of (70000 - 20000) for the last.
    assert.deepEqual(deadlines, [41000, 51000]);
  });

  it("runs without a deadline when the context has no clock", async () => {
    deadlines.length = 0;
    const clock = jobClock({} as Context, 1, 0);
    assert.equal(await clock(async () => "ran"), "ran");
    assert.deepEqual(deadlines, []);
  });
});

describe("handle30MinTimer", () => {
  beforeEach(() => {
    jobNames.length = 0;
    cleanup.mock.resetCalls();
  });

  it("schedules global song registration before any tenant scans", async () => {
    await handle30MinTimer({} as ScheduledEvent, {} as Context);
    assert.equal(jobNames[0], "commonsSyncOutput");
    assert.equal(jobNames.filter(n => n === "commonsSyncOutput").length, 1);
  });

  it("runs the conversation cleanup job", async () => {
    mock.method(console, "log", () => undefined);
    await handle30MinTimer({} as ScheduledEvent, {} as Context);
    assert.ok(jobNames.includes("conversationCleanup"));
    assert.equal(cleanup.mock.callCount(), 1);
  });

  it("resumes waiting workflow cards every 30 minutes, not once a day", async () => {
    mock.method(console, "log", () => undefined);
    await handle30MinTimer({} as ScheduledEvent, {} as Context);
    assert.ok(jobNames.includes("workflowSnoozed"));
  });

  // Birthday and anniversary rules run just after each church's local midnight (ChurchAppsSupport#1656).
  it("runs scheduled workflow rules every 30 minutes", async () => {
    mock.method(console, "log", () => undefined);
    await handle30MinTimer({} as ScheduledEvent, {} as Context);
    assert.ok(jobNames.includes("scheduledRules"));
  });
});

describe("the Saturday screen check", () => {
  it("covers Saturday in every time zone and nothing in mid-week", () => {
    assert.equal(isSaturdaySomewhere(new Date("2026-10-23T09:59:00Z")), false);
    assert.equal(isSaturdaySomewhere(new Date("2026-10-23T10:00:00Z")), true); // UTC+14
    assert.equal(isSaturdaySomewhere(new Date("2026-10-25T11:59:00Z")), true); // UTC-12
    assert.equal(isSaturdaySomewhere(new Date("2026-10-25T12:00:00Z")), false);
  });
});
