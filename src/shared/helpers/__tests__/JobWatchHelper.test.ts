import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, it, mock } from "node:test";

const send = mock.fn(async (..._args: unknown[]): Promise<void> => undefined);
const environment = { currentEnvironment: "Prod", supportEmail: "support@example.org" };
let successes: { jobName: string; startedAt: Date }[] = [];
mock.module("../Environment.js", { exports: { Environment: environment } });
mock.module("../TransactionalEmailHelper.js", { exports: { TransactionalEmailHelper: { sendTransactional: send } } });
mock.module("../../infrastructure/RepoManager.js", { exports: { RepoManager: { getRepos: async () => ({ jobRun: { loadLastSuccesses: async () => successes } }) } } });
const { JobWatchHelper } = await import("../JobWatchHelper.js");

const HOUR = 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 29, 12);
const ago = (hours: number) => new Date(NOW - hours * HOUR);
let runs: Record<string, number | undefined> = {};
let status = 200;
mock.method(globalThis, "fetch", async (url: string) => {
  const hours = runs[url.match(/workflows\/([^/]+)\//)![1]];
  return new Response(JSON.stringify({ workflow_runs: hours === undefined ? [] : [{ created_at: ago(hours).toISOString() }] }), { status });
});

describe("JobWatchHelper", () => {
  beforeEach(() => {
    environment.currentEnvironment = "Prod";
    status = 200;
    runs = { "storage-maintenance-health.yml": 1, "audit-demo-backups.yml": 1, "storage-audit.yml": 20 };
    successes = [{ jobName: "watchGithubJobs", startedAt: ago(0.5) }];
    send.mock.resetCalls();
    send.mock.mockImplementation(async () => undefined);
  });

  it("knows every job on the timers", () => {
    const source = readFileSync(path.join(import.meta.dirname, "../../../lambda/timer-handler.ts"), "utf8");
    const jobs = [...source.matchAll(/(?:runChurchJob|runGlobalJob|JobRunHelper\.run)\("([a-zA-Z]+)"/g)].map((m) => m[1]);
    assert.deepEqual([...Object.keys(JobWatchHelper.awsJobs), ...JobWatchHelper.occasionalJobs].sort(), [...new Set(jobs)].sort());
  });

  it("finds AWS jobs that stopped or keep failing, and skips ones never recorded", () => {
    const at = (jobName: string, hours: number) => ({ jobName, startedAt: ago(hours) });
    const latest = [at("dailyEmails", 1), at("dunningEmails", 1), at("scanReminders", 3), at("commonsNightly", 1)];
    const found = JobWatchHelper.awsProblems([at("dailyEmails", 1), at("dunningEmails", 30), at("scanReminders", 3)], latest, NOW);
    assert.deepEqual(found, [
      { job: "scanReminders", runsOn: "AWS", lastSuccess: ago(3).toISOString() },
      { job: "dunningEmails", runsOn: "AWS", lastSuccess: ago(30).toISOString() },
      { job: "commonsNightly", runsOn: "AWS", lastSuccess: undefined }
    ]);
  });

  it("lets the Saturday job rest all week, but not skip a weekend", () => {
    const at = (hours: number) => [{ jobName: "screenReadiness", startedAt: ago(hours) }];
    assert.deepEqual(JobWatchHelper.awsProblems(at(118), at(118), NOW), []);
    assert.equal(JobWatchHelper.awsProblems(at(7 * 24), at(7 * 24), NOW).length, 1);
  });

  it("is quiet when GitHub's jobs ran, even as late as GitHub sometimes runs them", async () => {
    runs = { "storage-maintenance-health.yml": 11, "audit-demo-backups.yml": 22, "storage-audit.yml": 28 };
    assert.deepEqual(await JobWatchHelper.watchGithub(NOW), { problems: 0, reported: 0 });
    assert.equal(send.mock.callCount(), 0);
  });

  it("emails once when a GitHub job passes its limit", async () => {
    runs["storage-maintenance-health.yml"] = 36.2;
    assert.deepEqual(await JobWatchHelper.watchGithub(NOW), { problems: 1, reported: 1 });
    assert.match(String(send.mock.calls[0].arguments[5]), /Check church upgrades and scheduled jobs/);
    runs["storage-maintenance-health.yml"] = 37;
    assert.deepEqual(await JobWatchHelper.watchGithub(NOW), { problems: 1, reported: 0 });
    assert.equal(send.mock.callCount(), 1);
  });

  it("still reports a stop that happened while this check was down", async () => {
    runs["audit-demo-backups.yml"] = 40;
    successes = [{ jobName: "watchGithubJobs", startedAt: ago(9) }];
    assert.equal((await JobWatchHelper.watchGithub(NOW))!.reported, 1);
  });

  it("reports everything wrong on its first run", async () => {
    runs["storage-audit.yml"] = undefined;
    successes = [];
    assert.equal((await JobWatchHelper.watchGithub(NOW))!.reported, 1);
  });

  it("fails, so the run is recorded as failed, when GitHub or the mail can't be reached", async () => {
    status = 403;
    await assert.rejects(JobWatchHelper.watchGithub(NOW), /403/);
    status = 200;
    runs["storage-maintenance-health.yml"] = 36.2;
    send.mock.mockImplementation(async () => { throw new Error("mail down"); });
    await assert.rejects(JobWatchHelper.watchGithub(NOW), /mail down/);
  });

  it("does nothing outside ChurchApps production", async () => {
    environment.currentEnvironment = "selfhost";
    assert.equal(await JobWatchHelper.watchGithub(NOW), undefined);
  });
});
