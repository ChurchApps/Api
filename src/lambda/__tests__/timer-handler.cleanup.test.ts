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
mock.module("../../shared/infrastructure/RepoManager.js", { exports: { RepoManager: { getRepos: mock.fn(async () => ({ conversation: { cleanup } })) } } });

const { handle30MinTimer } = await import("../timer-handler.js");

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
