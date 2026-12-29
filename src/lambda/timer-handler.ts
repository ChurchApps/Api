import { ScheduledEvent, Context } from "aws-lambda";

import { claimForRun, runTenantJob, runWebhookSweep, scanDeadlineAt, withScanDeadline, type ScanRun } from "../shared/infrastructure/demo/tenantJobs.js";
import { indexNightlyWork, nightlyScans } from "../shared/infrastructure/demo/nightlyIndex.js";
import { Environment } from "../shared/helpers/Environment.js";
import { JobRunHelper } from "../shared/helpers/JobRunHelper.js";

import { NotificationHelper } from "../modules/messaging/helpers/NotificationHelper.js";
import { RepoManager } from "../shared/infrastructure/RepoManager.js";
import { AutomationHelper } from "../modules/bridge/helpers/AutomationHelper.js";
import type { Repos as MessagingRepos } from "../modules/messaging/repositories/index.js";
import type { Repos as DoingRepos } from "../modules/doing/repositories/index.js";
import type { Repos as CommonsRepos } from "../modules/commons/repositories/index.js";
import type { Repos as ContentRepos } from "../modules/content/repositories/index.js";
import type { Repos as MembershipRepos } from "../modules/membership/repositories/index.js";

// Only jobs whose discovery query starts with tenant tables belong here.
// Keep global maintenance, shared directories and cross-church joins single-run.
const runChurchJob = (name: string, action: () => Promise<unknown>) =>
  JobRunHelper.run(name, () => runTenantJob(action, false, name));

// Splits what is left of the Lambda among the church scans still to run, after
// keeping a reserve for the global jobs that follow. A scan that reaches its
// share stops and resumes on the next run, so the function never times out
// (a timeout also makes Lambda retry the whole run twice).
// With a run, a scan left without time starts nothing: the retry gets to it.
export const jobClock = (context: Context | undefined, scans: number, reserveMs: number, run?: ScanRun) => {
  let left = scans;
  return <T>(action: () => Promise<T>): Promise<T> => {
    const remaining = context?.getRemainingTimeInMillis?.();
    const share = left > 0 ? left-- : 1;
    if (typeof remaining !== "number") return action();
    return withScanDeadline(Date.now() + Math.max(run ? 0 : 5000, (remaining - reserveMs) / share), action, run);
  };
};

// Friday 10:00 UTC to Sunday 12:00 UTC covers Saturday in every time zone.
export const isSaturdaySomewhere = (now = new Date()): boolean => {
  const day = now.getUTCDay();
  return day === 6 || (day === 5 && now.getUTCHours() >= 10) || (day === 0 && now.getUTCHours() < 12);
};

const initEnv = async () => {
  console.debug("[initEnv] Starting environment initialization...");
  if (!Environment.currentEnvironment) {
    console.debug("[initEnv] Environment not initialized, calling Environment.init...");
    await Environment.init(process.env.ENVIRONMENT || "dev");
    console.debug("[initEnv] Environment initialized");
  } else {
    console.debug("[initEnv] Environment already initialized (warm start)");
  }

  // Always initialize messaging helpers (repos may be undefined on warm starts)
  console.debug("[initEnv] Initializing messaging repos...");
  const repos = await RepoManager.getRepos<MessagingRepos>("messaging");
  // Recovered serving-request cards can create app alerts and human assignments.
  const { initializeNotificationDelivery } = await import("../modules/messaging/index.js");
  initializeNotificationDelivery(repos);
  console.debug("[initEnv] NotificationHelper initialized with repos");
  console.debug("[initEnv] Environment initialization complete");
};

export const handle30MinTimer = async (_event: ScheduledEvent, _context: Context): Promise<void> => {
  const startTime = Date.now();
  console.log("[handle30MinTimer] ========== TIMER START ==========");
  console.log("[handle30MinTimer] Timestamp:", new Date().toISOString());
  await initEnv();

  // Global work must run before tenant fan-out can exhaust the Lambda deadline.
  await JobRunHelper.run("commonsSyncOutput", async () => {
    const { MaintenanceHelper } = await import("../modules/commons/helpers/MaintenanceHelper.js");
    const commonsRepos = await RepoManager.getRepos<CommonsRepos>("commons");
    return MaintenanceHelper.syncRecentOutput(commonsRepos);
  });

  // GitHub checks these timers every hour; this checks GitHub's schedules, so neither side can stop unseen.
  await JobRunHelper.run("watchGithubJobs", async () => {
    const { JobWatchHelper } = await import("../shared/helpers/JobWatchHelper.js");
    return JobWatchHelper.watchGithub();
  });

  const checkScreens = isSaturdaySomewhere();

  // Seven church scans below (eight around Saturday); keep two minutes for the global jobs after them.
  const timed = jobClock(_context, checkScreens ? 8 : 7, 120000);
  await timed(() => runChurchJob("escalateDelivery", () => NotificationHelper.escalateDelivery()));
  await timed(() => runChurchJob("individualEmails", () => NotificationHelper.sendEmailNotifications("individual")));

  await timed(() => runChurchJob("approvalDigests", async () => {
    const { ApprovalHelper } = await import("../modules/content/helpers/ApprovalHelper.js");
    return ApprovalHelper.sendApprovalDigests();
  }));

  await timed(() => runChurchJob("automationRetries", async () => {
    const { ExecutionHelper } = await import("../modules/doing/helpers/ExecutionHelper.js");
    const doingRepos = await RepoManager.getRepos<DoingRepos>("doing");
    return ExecutionHelper.processDue(doingRepos);
  }));

  // Resume workflow cards whose wait has ended, so a "1 day" wait means about a day.
  await timed(() => runChurchJob("workflowSnoozed", async () => {
    const { WorkflowHelper } = await import("../modules/doing/helpers/WorkflowHelper.js");
    const doingRepos = await RepoManager.getRepos<DoingRepos>("doing");
    return WorkflowHelper.processSnoozed(doingRepos);
  }));

  // Scheduled rules (birthdays, anniversaries...) run just after each church's local midnight.
  await timed(() => runChurchJob("scheduledRules", async () => {
    const { RuleEngine } = await import("../modules/doing/helpers/RuleEngine.js");
    const doingRepos = await RepoManager.getRepos<DoingRepos>("doing");
    return RuleEngine.runScheduled(doingRepos, { nearChurchMidnight: true });
  }));

  await timed(() => runChurchJob("scanReminders", async () => {
    const { scanReminders } = await import("../modules/messaging/helpers/ReminderBootstrap.js");
    const messagingRepos = await RepoManager.getRepos<MessagingRepos>("messaging");
    return scanReminders(messagingRepos);
  }));

  // Opt-in Saturday email about FreePlay screens that aren't ready for Sunday.
  if (checkScreens) {
    await timed(() => runChurchJob("screenReadiness", async () => {
      const { ScreenReadinessHelper } = await import("../modules/doing/helpers/ScreenReadinessHelper.js");
      return ScreenReadinessHelper.run(await RepoManager.getRepos<DoingRepos>("doing"));
    }));
  }

  await JobRunHelper.run("reapStaleConnections", async () => {
    const { SocketHelper } = await import("../modules/messaging/helpers/SocketHelper.js");
    const messagingRepos = await RepoManager.getRepos<MessagingRepos>("messaging");
    return SocketHelper.reapStaleConnections(messagingRepos);
  });

  await JobRunHelper.run("conversationCleanup", async () => {
    const messagingRepos = await RepoManager.getRepos<MessagingRepos>("messaging");
    return messagingRepos.conversation.cleanup();
  });

  const { demoStore } = await import("../shared/infrastructure/demo/ChurchStore.js");
  const store = demoStore();
  if (store?.sqliteDirectory) {
    const { archiveIdleChurches } = await import("../shared/infrastructure/demo/churchArchive.js");
    await JobRunHelper.run("archiveIdleChurches", () => archiveIdleChurches(store, () => _context.getRemainingTimeInMillis()));
  }

  // Last, because it can take minutes. Does nothing except early on Tuesdays.
  await JobRunHelper.run("testRestores", async () => {
    const { RestoreTestHelper } = await import("../shared/helpers/RestoreTestHelper.js");
    return RestoreTestHelper.run(() => _context?.getRemainingTimeInMillis?.() ?? 0);
  });

  console.log("[handle30MinTimer] ========== TIMER COMPLETE ==========");
  console.log("[handle30MinTimer] Total execution time:", Date.now() - startTime, "ms");
};

export const handleMidnightTimer = async (_event: ScheduledEvent, _context: Context): Promise<void> => {
  const startTime = Date.now();
  console.log("[handleMidnightTimer] ========== TIMER START ==========");
  console.log("[handleMidnightTimer] Timestamp:", new Date().toISOString());
  await initEnv();

  // The scans stop in time and the two Lambda retries continue them; the event id is the
  // same on a retry. Three minutes are kept for the global jobs.
  const reserveMs = 180000;
  const run: ScanRun | undefined = _event?.id ? { id: _event.id, unfinished: [] } : undefined;
  const runGlobalJob = (name: string, action: () => Promise<unknown>) =>
    JobRunHelper.run(name, async () => (await claimForRun(name, run)) ? action() : undefined);

  // Find the churches with nothing to do first, so the scans below skip them. It gets at most half
  // of the time: a scan still visits the churches this did not reach.
  await jobClock(_context, 2, reserveMs)(() => JobRunHelper.run("indexNightlyWork", () => indexNightlyWork(nightlyScans, scanDeadlineAt() ?? Infinity, run)));

  // Tomorrow's reminders and yesterday's attendance depend on tonight, so these two go first with all the time they need.
  await jobClock(_context, 1, reserveMs, run)(() => runChurchJob("expandReminders", async () => {
    const { expandReminders } = await import("../modules/messaging/helpers/ReminderBootstrap.js");
    const messagingRepos = await RepoManager.getRepos<MessagingRepos>("messaging");
    return expandReminders(messagingRepos);
  }));
  await jobClock(_context, 1, reserveMs, run)(() => runChurchJob("remindGroupAttendance", () => AutomationHelper.remindGroupAttendance()));

  // Seven church scans share what is left.
  const timed = jobClock(_context, 7, reserveMs, run);

  await timed(() => runChurchJob("advanceRecurringServices", async () => {
    const contentRepos = await RepoManager.getRepos<ContentRepos>("content");
    const { RecurringStreamHelper } = await import("../modules/content/helpers/RecurringStreamHelper.js");
    return RecurringStreamHelper.advanceStale(contentRepos.streamingService);
  }));

  // Re-evaluate auto-refresh Lists (saved filters) and run their attached actions.
  await timed(() => runChurchJob("refreshAutoLists", async () => {
    const { ListRefreshHelper } = await import("../modules/membership/helpers/ListRefreshHelper.js");
    return ListRefreshHelper.refreshAutoLists();
  }));

  // Annual grade promotion for churches that opted in via the gradePromotionDate setting.
  await timed(() => runChurchJob("gradePromotions", async () => {
    const { GradePromotionHelper } = await import("../modules/membership/helpers/GradePromotionHelper.js");
    return GradePromotionHelper.checkPromotions();
  }));

  // Automation execution history retention (>= 32 days required; we keep 90).
  await timed(() => runChurchJob("purgeAutomationExecutions", async () => {
    const doingRepos = await RepoManager.getRepos<DoingRepos>("doing");
    return doingRepos.automationExecution.purgeOld();
  }));

  // Audit log retention (365 days) — must stay above any future undo window.
  await timed(() => runChurchJob("purgeAuditLogs", async () => {
    const membershipRepos = await RepoManager.getRepos<MembershipRepos>("membership");
    await membershipRepos.auditLog.deleteOld(365);
    return membershipRepos.auditLog.scrubCredentials();
  }));

  await runGlobalJob("purgeJobRuns", async () => {
    const membershipRepos = await RepoManager.getRepos<MembershipRepos>("membership");
    return membershipRepos.jobRun.deleteOld(30);
  });

  // Failed-login counters expire after minutes; a day of slack is plenty before reclaiming rows.
  await runGlobalJob("purgeLoginAttempts", async () => {
    const membershipRepos = await RepoManager.getRepos<MembershipRepos>("membership");
    return membershipRepos.loginAttempt.deleteOld(1);
  });

  // Reads one list in the directory; visits no church.
  await runGlobalJob("checkMissingGifts", async () => {
    const { MissingGiftHelper } = await import("../modules/giving/helpers/MissingGiftHelper.js");
    return MissingGiftHelper.report();
  });

  await timed(() => runChurchJob("dunningEmails", async () => {
    const { DunningHelper } = await import("../modules/giving/helpers/DunningHelper.js");
    return DunningHelper.run();
  }));

  await timed(() => runChurchJob("dailyEmails", () => NotificationHelper.sendEmailNotifications("daily")));

  await runGlobalJob("commonsNightly", async () => {
    const { MaintenanceHelper } = await import("../modules/commons/helpers/MaintenanceHelper.js");
    const commonsRepos = await RepoManager.getRepos<CommonsRepos>("commons");
    return MaintenanceHelper.nightly(commonsRepos);
  });
  await runGlobalJob("commonsWriterStats", async () => {
    const { CommonsMauticHelper } = await import("../modules/commons/helpers/CommonsMauticHelper.js");
    const commonsRepos = await RepoManager.getRepos<CommonsRepos>("commons");
    return CommonsMauticHelper.syncAllWriters(commonsRepos);
  });

  if (run?.unfinished.length) throw new Error(`Nightly church scans need another run: ${run.unfinished.join(", ")}`);

  console.log("[handleMidnightTimer] ========== TIMER COMPLETE ==========");
  console.log("[handleMidnightTimer] Total execution time:", Date.now() - startTime, "ms");
};

export const handleWebhookTimer = async (_event: ScheduledEvent, _context: Context): Promise<void> => {
  await initEnv();
  await runWebhookSweep(_context?.getRemainingTimeInMillis?.() ?? 300000, async () => {
    // Two church scans share the minute timer; keep a few seconds to release the sweep lock.
    const timed = jobClock(_context, 2, 15000);
    await timed(() => JobRunHelper.run("webhookDeliveries", async () => {
      const { WebhookDeliveryWorker } = await import("../shared/webhooks/index.js");
      const repos = await RepoManager.getRepos<MembershipRepos>("membership");
      return WebhookDeliveryWorker.process(repos);
    }));
    // Scheduled push notifications go out on this one-minute clock (ChurchAppsSupport#1411).
    await timed(() => runChurchJob("scheduledNotifications", async () => {
      const { ScheduledNotificationHelper } = await import("../modules/messaging/helpers/ScheduledNotificationHelper.js");
      const messagingRepos = await RepoManager.getRepos<MessagingRepos>("messaging");
      const pushes = await ScheduledNotificationHelper.dispatchDue(messagingRepos);
      // The rest of any large group email or text shares the clock and the job row.
      const { GroupSendHelper } = await import("../modules/messaging/helpers/GroupSendHelper.js");
      return { ...pushes, ...(await GroupSendHelper.processDue(messagingRepos)) };
    }));
  });
};

export const handleScheduledTasks = async (_event: ScheduledEvent, _context: Context): Promise<void> => {
  await initEnv();
  console.log("Scheduled tasks timer triggered");

  // Same plan as the nightly timer: skip churches with nothing due, stop in time, and let the
  // Lambda retries carry on where this attempt stopped, so nobody is reminded twice.
  const reserveMs = 15000;
  const run: ScanRun | undefined = _event?.id ? { id: _event.id, unfinished: [] } : undefined;
  await jobClock(_context, 2, reserveMs)(() => JobRunHelper.run("indexOverdueWork", () => indexNightlyWork(["workflowOverdue"], scanDeadlineAt() ?? Infinity, run)));

  const doingRepos = await RepoManager.getRepos<DoingRepos>("doing");

  // Workflow card overdue reminders (the un-snooze sweep runs on the 30-minute timer).
  await jobClock(_context, 1, reserveMs, run)(() => runChurchJob("workflowOverdue", async () => {
    const { WorkflowHelper } = await import("../modules/doing/helpers/WorkflowHelper.js");
    return WorkflowHelper.processOverdue(doingRepos);
  }));

  if (run?.unfinished.length) throw new Error(`Overdue reminders need another run: ${run.unfinished.join(", ")}`);

  console.log("Scheduled tasks completed");
};
