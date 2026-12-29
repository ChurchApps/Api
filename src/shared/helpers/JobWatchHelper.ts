import { RepoManager } from "../infrastructure/RepoManager.js";
import type { Repos as MembershipRepos } from "../../modules/membership/repositories/index.js";
import type { JobRun } from "../../modules/membership/models/index.js";
import { Environment } from "./Environment.js";
import { TransactionalEmailHelper } from "./TransactionalEmailHelper.js";

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

export interface JobProblem {
  job: string;
  runsOn: "AWS" | "GitHub";
  /** The last successful run, if there is one on record. */
  lastSuccess?: string;
}

interface GithubJob {
  name: string;
  workflow: string;
  /** How long after its last success the job counts as stopped or failing. */
  limitMs: number;
}

// How long after its last success a job counts as stopped or failing. The Api's hourly GitHub check
// (deploy/prod-directory/job_health.py) alerts on the AWS jobs; here they only feed the Today page.
const EVERY_MINUTE = 15 * MINUTE;
const EVERY_HALF_HOUR = 100 * MINUTE;
const DAILY = 26 * HOUR;
// Runs from Friday 10:00 to Sunday 12:00 UTC, then rests for almost five days.
const AROUND_SATURDAY = 6 * 24 * HOUR;
// GitHub starts scheduled workflows late: an "hourly" one has gone 22 hours between runs, a daily one 27.
const ON_GITHUB = 36 * HOUR;

export class JobWatchHelper {
  // A test compares this list with the timers.
  static readonly awsJobs: Record<string, number> = {
    webhookDeliveries: EVERY_MINUTE,
    scheduledNotifications: EVERY_MINUTE,
    commonsSyncOutput: EVERY_HALF_HOUR,
    escalateDelivery: EVERY_HALF_HOUR,
    individualEmails: EVERY_HALF_HOUR,
    approvalDigests: EVERY_HALF_HOUR,
    automationRetries: EVERY_HALF_HOUR,
    workflowSnoozed: EVERY_HALF_HOUR,
    scheduledRules: EVERY_HALF_HOUR,
    scanReminders: EVERY_HALF_HOUR,
    screenReadiness: AROUND_SATURDAY,
    reapStaleConnections: EVERY_HALF_HOUR,
    conversationCleanup: EVERY_HALF_HOUR,
    watchGithubJobs: EVERY_HALF_HOUR,
    testRestores: EVERY_HALF_HOUR,
    indexNightlyWork: DAILY,
    expandReminders: DAILY,
    remindGroupAttendance: DAILY,
    advanceRecurringServices: DAILY,
    refreshAutoLists: DAILY,
    gradePromotions: DAILY,
    purgeAutomationExecutions: DAILY,
    purgeAuditLogs: DAILY,
    purgeJobRuns: DAILY,
    purgeLoginAttempts: DAILY,
    dunningEmails: DAILY,
    dailyEmails: DAILY,
    checkMissingGifts: DAILY,
    commonsNightly: DAILY,
    commonsWriterStats: DAILY,
    indexOverdueWork: DAILY,
    workflowOverdue: DAILY
  };

  // Runs on hosted storage only, so a gap says nothing.
  static readonly occasionalJobs = ["archiveIdleChurches"];

  // GitHub turns scheduled workflows off after 60 quiet days.
  static readonly githubJobs: GithubJob[] = [
    { name: "Check church upgrades and scheduled jobs", workflow: "storage-maintenance-health.yml", limitMs: ON_GITHUB },
    { name: "Audit demo backups", workflow: "audit-demo-backups.yml", limitMs: ON_GITHUB },
    { name: "Verify production backup coverage", workflow: "storage-audit.yml", limitMs: ON_GITHUB }
  ];

  /** GitHub's jobs belong to ChurchApps, so only its own production server watches them. */
  static watchesGithub(): boolean {
    return Environment.currentEnvironment?.toLowerCase() === "prod";
  }

  // A job with no record is new, or this server is. One that stops is flagged long before its 30 days of records are gone.
  static awsProblems(lastSuccesses: JobRun[], latest: JobRun[], now = Date.now()): JobProblem[] {
    const succeeded = new Map(lastSuccesses.map((r) => [r.jobName, new Date(r.startedAt)]));
    const seen = new Set(latest.map((r) => r.jobName));
    return Object.entries(this.awsJobs)
      .filter(([job, limit]) => seen.has(job) && !(now - (succeeded.get(job)?.getTime() ?? 0) <= limit))
      .map(([job]) => ({ job, runsOn: "AWS", lastSuccess: succeeded.get(job)?.toISOString() }));
  }

  /** Throws when GitHub can't be asked, so silence is never taken for good news. */
  static async githubProblems(now = Date.now()): Promise<(JobProblem & { since: number })[]> {
    const found = await Promise.all(this.githubJobs.map(async (job) => {
      const url = `https://api.github.com/repos/ChurchApps/Api/actions/workflows/${job.workflow}/runs?event=schedule&status=success&per_page=1`;
      const res = await fetch(url, { headers: { accept: "application/vnd.github+json", "user-agent": "job-watch" }, signal: AbortSignal.timeout(8000) });
      if (!res.ok) throw new Error(`GitHub answered ${res.status} for ${job.workflow}`);
      const body = await res.json() as { workflow_runs?: { created_at: string }[] };
      if (!Array.isArray(body.workflow_runs)) throw new Error(`GitHub sent no runs list for ${job.workflow}`);
      const last = body.workflow_runs[0]?.created_at;
      const since = last ? new Date(last).getTime() + job.limitMs : 0;
      return { job: job.name, runsOn: "GitHub" as const, lastSuccess: last, since };
    }));
    return found.filter((p) => now > p.since);
  }

  /**
   * Emails support about GitHub jobs that stopped or keep failing, once each: only those that passed their limit
   * after this check last succeeded. A failed email fails the run, so the next one tries again.
   */
  static async watchGithub(now = Date.now()): Promise<{ problems: number; reported: number } | undefined> {
    if (!this.watchesGithub()) return undefined;
    const problems = await this.githubProblems(now);
    const repos = await RepoManager.getRepos<MembershipRepos>("membership");
    const previous = (await repos.jobRun.loadLastSuccesses()).find((r) => r.jobName === "watchGithubJobs");
    const previousAt = previous ? new Date(previous.startedAt).getTime() : -1;
    const fresh = problems.filter((p) => p.since > previousAt);
    if (fresh.length > 0) {
      const contents = `
        <h3 style="font-size: 20px;">A scheduled job stopped</h3>
        <p style="font-size: 15px;">These jobs run on GitHub and have not succeeded when they should have:</p>
        <ul style="font-size: 15px; text-align: left;">${fresh.map((p) => `<li>${p.job}. Last success: ${p.lastSuccess ? new Date(p.lastSuccess).toUTCString() : "none on record"}</li>`).join("")}</ul>
        <p style="font-size: 15px;">Open <a href="https://github.com/ChurchApps/Api/actions">the Api's Actions page</a> to see whether the job failed or was turned off. You won't get another email about the same stop.</p>
      `;
      await TransactionalEmailHelper.sendTransactional(Environment.supportEmail, Environment.supportEmail, "B1", Environment.b1AdminRoot ?? "", "A scheduled job stopped", contents);
    }
    return { problems: problems.length, reported: fresh.length };
  }
}
