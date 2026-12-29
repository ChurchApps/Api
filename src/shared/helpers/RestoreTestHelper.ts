import { createRequire } from "node:module";
import { sql } from "kysely";
import { KyselyPool } from "../infrastructure/KyselyPool.js";
import { demoStore, withDemoChurch } from "../infrastructure/demo/ChurchStore.js";
import { productionDirectorySqliteEnabled } from "../infrastructure/demo/productionChurchStorage.js";
import { claimForRun } from "../infrastructure/demo/tenantJobs.js";
import { Environment } from "./Environment.js";
import { TransactionalEmailHelper } from "./TransactionalEmailHelper.js";

const FUNCTION = "api-prod-restore-test"; // deploy/restore-test/stack.yaml
const MINUTE = 60 * 1000;
const FUNCTION_LIMIT = 5 * MINUTE;
// Changes reach the backup within about 15 minutes. Anything older than this must be in the copy.
const SETTLED = 45 * MINUTE;

type Counts = Record<string, number>;
interface RestoredCopy { ok: boolean; reason?: string; none?: boolean; savedAt?: string; counts?: Counts; lastChange?: string | null }
export interface RestoreResult {
  churches: { church: string; kind: string; copies: { churches: RestoredCopy; weekly: RestoredCopy; biweekly: RestoredCopy } }[];
  directory: RestoredCopy;
  withoutBackup: string[];
  seconds: number;
}

const slotNames = { churches: "latest", weekly: "weekly", biweekly: "two-week" };

/**
 * Tuesday, 2 to 5 AM Central: has a separate function restore four churches' backups, then compares the copies with the
 * live churches here. The function can read backups but no live church; the Api can read live churches but no backups.
 */
export class RestoreTestHelper {
  /** The date when it is time for the week's test, otherwise undefined. */
  static dueDate(now: number): string | undefined {
    const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago", weekday: "short", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" })
      .formatToParts(now).map((p) => [p.type, p.value]));
    const hour = Number(parts.hour);
    return parts.weekday === "Tue" && hour >= 2 && hour < 5 ? `${parts.year}-${parts.month}-${parts.day}` : undefined;
  }

  static async run(remaining: () => number, now = Date.now()): Promise<{ restored: number; problems: number; seconds: number } | undefined> {
    const date = this.dueDate(now);
    if (!date || !productionDirectorySqliteEnabled()) return undefined;
    // The next half hour tries again when this run has too little time left to wait for the answer.
    if (remaining() < FUNCTION_LIMIT + MINUTE) return undefined;
    if (!await claimForRun("testRestores", { id: date, unfinished: [] })) return undefined;

    let result: RestoreResult | undefined;
    let problems: string[];
    try {
      const churches = await demoStore().sqliteChurches(true, false);
      const known = new Set(churches);
      const { rows } = await sql<{ id: string; registrationDate: Date }>`select id, registrationDate from churches where archivedDate is null order by registrationDate desc limit 50`
        .execute(KyselyPool.getDb("membership"));
      const newest = rows.filter((r) => known.has(r.id));
      result = await this.restore({ churches, newest: newest.map((r) => r.id) });
      // A church that signed up moments ago may not have its first copy yet.
      const justSignedUp = new Set(newest.filter((r) => now - new Date(r.registrationDate).getTime() < 2 * SETTLED).map((r) => r.id));
      problems = await this.compare(result, justSignedUp, now);
    } catch (e) {
      console.error("[RestoreTestHelper] The restore test did not finish:", e);
      problems = ["The test did not finish, so this week no restore was proven. The Api's log has the error."];
    }
    if (problems.length > 0) await this.sendAlert(problems);
    return { restored: result?.churches.length ?? 0, problems: problems.length, seconds: result?.seconds ?? 0 };
  }

  private static async restore(event: { churches: string[]; newest: string[] }): Promise<RestoreResult> {
    const { LambdaClient, InvokeCommand } = createRequire(import.meta.url)("@aws-sdk/client-lambda") as typeof import("@aws-sdk/client-lambda");
    const client = new LambdaClient({ region: "us-east-2", maxAttempts: 1 });
    try {
      const reply = await client.send(new InvokeCommand({ FunctionName: FUNCTION, Payload: Buffer.from(JSON.stringify(event)) }), { abortSignal: AbortSignal.timeout(FUNCTION_LIMIT + 10000) });
      if (reply.FunctionError) throw new Error(`Restore function failed: ${reply.FunctionError}`);
      const result = JSON.parse(Buffer.from(reply.Payload!).toString()) as RestoreResult;
      if (!result?.churches?.length || !result.directory) throw new Error("Restore function restored nothing");
      return result;
    } finally {
      client.destroy();
    }
  }

  /** What is wrong with the copies, in words that name no church. */
  static async compare(result: RestoreResult, justSignedUp: Set<string>, now: number): Promise<string[]> {
    const problems: string[] = [];
    const missing = result.withoutBackup.filter((id) => !justSignedUp.has(id)).length;
    if (missing > 0) problems.push(`${missing} ${missing === 1 ? "church has" : "churches have"} no backup at all.`);
    for (const { church, kind, copies } of result.churches) {
      for (const [slot, copy] of Object.entries(copies)) {
        if (!copy.ok) problems.push(`The ${slotNames[slot as keyof typeof slotNames]} copy of the ${kind} church could not be restored (${copy.reason}).`);
      }
      if (!copies.churches.ok) continue;
      try {
        problems.push(...(await this.compareChurch(church, copies.churches, now)).map((p) => `The ${kind} church: ${p}`));
      } catch (e) {
        console.error("[RestoreTestHelper] Could not read a live church:", e);
        problems.push(`The ${kind} church's copy opened, but the live church could not be read to compare it.`);
      }
    }
    if (!result.directory.ok) problems.push(`The copy of the shared directory (logins and the list of churches) could not be restored (${result.directory.reason}).`);
    else problems.push(...this.differences(result.directory.counts!, await this.liveCounts(Object.keys(result.directory.counts!).map((name) => `membership.${name}`))).map((p) => `The shared directory: ${p}`));
    return problems;
  }

  private static async compareChurch(church: string, copy: RestoredCopy, now: number): Promise<string[]> {
    return withDemoChurch(church, async () => {
      const problems = this.differences(copy.counts!, await this.liveCounts(Object.keys(copy.counts!)));
      const cutoff = new Date(now - SETTLED).toISOString().slice(0, 19).replace("T", " ");
      const { rows } = await sql<{ at: Date | string | null }>`select max(created) as at from auditLogs where created < ${cutoff}`.execute(KyselyPool.getDb("membership"));
      const live = this.time(rows[0]?.at);
      if (live > this.time(copy.lastChange)) problems.push("the copy is missing the latest changes, so new backups may have stopped.");
      return problems;
    });
  }

  // Stored times are UTC without a zone.
  private static time(value: Date | string | null | undefined): number {
    if (!value) return 0;
    return value instanceof Date ? value.getTime() : new Date(value.replace(" ", "T").replace(/Z?$/, "Z")).getTime();
  }

  private static async liveCounts(tables: string[]): Promise<Counts> {
    const byModule = new Map<string, string[]>();
    for (const table of tables) {
      const [module, name] = table.split(".");
      if (!/^[a-z]+$/.test(module) || !/^\w+$/.test(name)) throw new Error("Unexpected table name");
      byModule.set(module, [...(byModule.get(module) ?? []), name]);
    }
    const counts: Counts = {};
    for (const [module, names] of byModule) {
      const columns = names.map((name) => sql`(select count(*) from ${sql.table(name)}) as ${sql.ref(name)}`);
      const { rows } = await sql<Counts>`select ${sql.join(columns)}`.execute(KyselyPool.getDb(module));
      for (const name of names) counts[`${module}.${name}`] = Number(rows[0][name]);
    }
    return counts;
  }

  // The live side keeps changing while the copy is up to 15 minutes old, so a few rows may differ.
  private static differences(copy: Counts, live: Counts): string[] {
    const off = Object.entries(copy).map(([name, count]) => ({ name: name.split(".").pop()!, count, live: live[name] ?? live[`membership.${name}`] }))
      .filter((t) => !(Math.abs(t.count - t.live) <= Math.max(20, t.live * 0.02)));
    return off.map((t) => `${t.name} has ${t.count.toLocaleString("en-US")} rows in the copy and ${t.live?.toLocaleString("en-US") ?? "none"} live.`);
  }

  private static async sendAlert(problems: string[]): Promise<void> {
    const contents = `
      <h3 style="font-size: 20px;">The weekly restore test found a problem</h3>
      <p style="font-size: 15px;">Every Tuesday we restore the backups of four churches and compare them with the live churches. This week:</p>
      <ul style="font-size: 15px; text-align: left;">${problems.slice(0, 20).map((p) => `<li>${p}</li>`).join("")}</ul>
      <p style="font-size: 15px;">Until this is fixed, don't count on the backups.</p>
    `;
    await TransactionalEmailHelper.sendTransactional(Environment.supportEmail, Environment.supportEmail, "B1", Environment.b1AdminRoot ?? "", "The weekly restore test found a problem", contents);
  }
}
