import { beforeEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { AsyncLocalStorage } from "node:async_hooks";
import { Kysely, SqliteDialect } from "kysely";
import type { ScheduledEvent, Context } from "aws-lambda";

// Drives the real nightly handler and tenant scan against a simulated clock: every church
// visit costs time, and work after the Lambda's 840 seconds never happened.
const LAMBDA_MS = 840000;
const churches = Array.from({ length: 300 }, (_, i) => `church${String(i).padStart(3, "0")}`);
const scope = new AsyncLocalStorage<string>();
let now = 0;
let end = 0;
let visitMs = 0;
let visits: { job: string; church: string }[] = [];
let globals: string[] = [];

const locks = new DatabaseSync(":memory:");
locks.exec("CREATE TABLE assignmentLocks(lockKey TEXT PRIMARY KEY NOT NULL, owner TEXT NOT NULL, expiresAt INTEGER NOT NULL)");
const directory = new Kysely<unknown>({
  dialect: new SqliteDialect({
    database: {
      close: () => locks.close(),
      prepare: (text: string) => {
        const statement = locks.prepare(text);
        return {
          reader: /^\s*select/i.test(text),
          all: (args: readonly unknown[]) => statement.all(...(args as string[])),
          run: (args: readonly unknown[]) => statement.run(...(args as string[])),
          iterate: (args: readonly unknown[]) => statement.iterate(...(args as string[]))
        };
      }
    } as never
  })
});

const visit = (job: string) => async () => {
  now += visitMs;
  if (now <= end) visits.push({ job, church: scope.getStore()! });
};
const once = (job: string) => async () => { if (now <= end) globals.push(job); };

const store = {
  sqliteDirectory: true,
  directory: () => directory,
  sqliteChurches: async () => churches,
  scanHasNoWork: async () => false,
  current: () => ({ sqlite: true })
};
mock.module("../../shared/infrastructure/demo/ChurchStore.js", { exports: { demoStore: () => store, withDemoChurch: (church: string, fn: () => Promise<unknown>) => scope.run(church, fn) } });
mock.module("../../shared/infrastructure/demo/productionChurchStorage.js", { exports: { productionDirectorySqliteEnabled: () => true } });
let indexSlow = false;
mock.module("../../shared/infrastructure/demo/nightlyIndex.js", { exports: { nightlyScans: ["dailyEmails"], indexNightlyWork: async (_scans: string[], deadline: number) => { if (indexSlow) now = deadline; } } });
mock.module("../../shared/infrastructure/demo/ownedRoutes.js", { exports: { withActiveOwnedChurch: async () => undefined } });
mock.module("../../shared/helpers/Environment.js", { exports: { Environment: { currentEnvironment: "test", init: mock.fn() } } });
mock.module("../../shared/helpers/JobRunHelper.js", { exports: { JobRunHelper: { run: async (_name: string, fn: () => Promise<unknown>) => { await fn(); } } } });
mock.module("../../shared/infrastructure/RepoManager.js", {
  exports: {
    RepoManager: {
      getRepos: async () => ({
        streamingService: {},
        automationExecution: { purgeOld: visit("purgeAutomationExecutions") },
        auditLog: { deleteOld: visit("purgeAuditLogs"), scrubCredentials: async () => 0 },
        jobRun: { deleteOld: once("purgeJobRuns") },
        loginAttempt: { deleteOld: once("purgeLoginAttempts") }
      })
    }
  }
});
mock.module("../../modules/messaging/index.js", { exports: { initializeNotificationDelivery: mock.fn() } });
mock.module("../../modules/messaging/helpers/NotificationHelper.js", { exports: { NotificationHelper: { sendEmailNotifications: visit("dailyEmails") } } });
mock.module("../../modules/bridge/helpers/AutomationHelper.js", { exports: { AutomationHelper: { remindGroupAttendance: visit("remindGroupAttendance") } } });
mock.module("../../modules/content/helpers/RecurringStreamHelper.js", { exports: { RecurringStreamHelper: { advanceStale: visit("advanceRecurringServices") } } });
mock.module("../../modules/membership/helpers/ListRefreshHelper.js", { exports: { ListRefreshHelper: { refreshAutoLists: visit("refreshAutoLists") } } });
mock.module("../../modules/membership/helpers/GradePromotionHelper.js", { exports: { GradePromotionHelper: { checkPromotions: visit("gradePromotions") } } });
mock.module("../../modules/messaging/helpers/ReminderBootstrap.js", { exports: { expandReminders: visit("expandReminders") } });
mock.module("../../modules/giving/helpers/DunningHelper.js", { exports: { DunningHelper: { run: visit("dunningEmails") } } });
mock.module("../../modules/giving/helpers/MissingGiftHelper.js", { exports: { MissingGiftHelper: { report: once("checkMissingGifts") } } });
mock.module("../../modules/commons/helpers/MaintenanceHelper.js", { exports: { MaintenanceHelper: { nightly: once("commonsNightly") } } });
mock.module("../../modules/commons/helpers/CommonsMauticHelper.js", { exports: { CommonsMauticHelper: { syncAllWriters: once("commonsWriterStats") } } });

mock.module("../../modules/doing/helpers/WorkflowHelper.js", { exports: { WorkflowHelper: { processOverdue: visit("workflowOverdue") } } });

const { handleMidnightTimer, handleScheduledTasks } = await import("../timer-handler.js");

mock.method(Date, "now", () => now);
mock.method(console, "log", () => undefined);
mock.method(console, "info", () => undefined);
mock.method(console, "warn", () => undefined);
mock.method(console, "debug", () => undefined);

// Lambda runs an asynchronous event once, then retries it twice when it throws or times out.
async function night(id: string, handler = handleMidnightTimer, limit = LAMBDA_MS) {
  let attempts = 0;
  let timeouts = 0;
  while (attempts < 3) {
    attempts++;
    end = now + limit;
    let failed = false;
    try {
      await handler({ id } as ScheduledEvent, { getRemainingTimeInMillis: () => end - now } as Context);
    } catch {
      failed = true;
    }
    if (now > end) timeouts++;
    if (!failed && now <= end) break;
    now = Math.max(now, end) + 60000;
  }
  return { attempts, timeouts };
}
const reached = (job: string) => visits.filter((v) => v.job === job).map((v) => v.church).sort();

describe("handleMidnightTimer", () => {
  beforeEach(() => {
    now = Date.UTC(2026, 11, 22, 5);
    visits = [];
    globals = [];
    indexSlow = false;
    locks.exec("DELETE FROM assignmentLocks");
  });

  it("finishes in one run when the church scans fit", async () => {
    visitMs = 10;
    assert.deepEqual(await night("a"), { attempts: 1, timeouts: 0 });
    for (const job of ["expandReminders", "remindGroupAttendance", "purgeAuditLogs", "dunningEmails", "dailyEmails"]) {
      assert.deepEqual(reached(job), churches, job);
    }
  });

  it("leaves the scans half of the time when looking for work is slow", async () => {
    visitMs = 10;
    indexSlow = true;
    assert.deepEqual(await night("a"), { attempts: 1, timeouts: 0 });
    assert.deepEqual(reached("dailyEmails"), churches);
  });

  // ChurchAppsSupport#1863: reminders were behind five other scans and never got their turn.
  it("lines up reminders for every church, once, when the scans do not fit in one run", async () => {
    visitMs = 900;
    const { timeouts } = await night("a");
    assert.deepEqual(reached("expandReminders"), churches);
    assert.equal(timeouts, 0);
  });

  it("continues on a retry where the last attempt stopped, without repeating a church", async () => {
    visitMs = 900;
    assert.deepEqual(await night("a"), { attempts: 3, timeouts: 0 });
    for (const job of ["expandReminders", "remindGroupAttendance", "dailyEmails"]) {
      assert.equal(new Set(reached(job)).size, reached(job).length, job);
    }
    assert.deepEqual(reached("remindGroupAttendance"), churches);
  });

  it("lines up reminders for every church again the next night", async () => {
    visitMs = 900;
    await night("a");
    visits = [];
    await night("b");
    assert.deepEqual(reached("expandReminders"), churches);
  });

  it("reaches every church across nights when even the retries run out of time", async () => {
    visitMs = 2000;
    for (const id of ["a", "b", "c", "d", "e", "f"]) await night(id);
    for (const job of ["expandReminders", "refreshAutoLists", "dailyEmails"]) assert.deepEqual([...new Set(reached(job))], churches, job);
  });

  it("runs the global jobs once a night, not on every retry", async () => {
    visitMs = 900;
    await night("a");
    assert.deepEqual(globals.sort(), ["checkMissingGifts", "commonsNightly", "commonsWriterStats", "purgeJobRuns", "purgeLoginAttempts"]);
  });
});

describe("handleScheduledTasks", () => {
  beforeEach(() => {
    now = Date.UTC(2026, 11, 22, 5);
    visits = [];
    locks.exec("DELETE FROM assignmentLocks");
  });

  it("reminds each church about overdue tasks once, over as many attempts as it takes", async () => {
    visitMs = 2000;
    assert.deepEqual(await night("a", handleScheduledTasks, 300000), { attempts: 3, timeouts: 0 });
    assert.deepEqual(reached("workflowOverdue"), churches);
  });
});
