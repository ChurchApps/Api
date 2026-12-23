import { withoutChurchAccess } from "./churchAccess.js";
import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { sql } from "kysely";
import { productionDirectorySqliteEnabled } from "./productionChurchStorage.js";
import { demoStore, withDemoChurch } from "./ChurchStore.js";
import { withActiveOwnedChurch } from "./ownedRoutes.js";

const sqliteConcurrency = 3;
// Hints are maintained by writes, but a bypassed writer or a failed hint update
// must not strand work forever. One worker per scan periodically reconciles all
// active SQLite churches. assignmentLocks is directory shared and durable.
const scanReconcileSeconds = 6 * 60 * 60;
const scanReconcileBatchSize = 100;

async function reconciliationBatch(scan?: string): Promise<string[] | undefined> {
  if (!["webhookDeliveries", "workflowSnoozed", "scanReminders"].includes(scan) || !productionDirectorySqliteEnabled()) return;
  const directory = demoStore().directory("doing");
  const key = `timer:scan-reconcile:${scan}`;
  const interval = scan === "webhookDeliveries" ? 300 : scanReconcileSeconds;
  const { numAffectedRows } = await sql`
    insert into assignmentLocks (lockKey, owner, expiresAt)
    values (${key}, '', unixepoch() + ${interval})
    on conflict(lockKey) do update set expiresAt=excluded.expiresAt
    where assignmentLocks.expiresAt <= unixepoch()
  `.execute(directory);
  if (numAffectedRows !== 1n) return;
  const { rows } = await sql<{ owner: string }>`select owner from assignmentLocks where lockKey=${key}`.execute(directory);
  const churches = await demoStore().sqliteChurchBatch(rows[0]?.owner || "", scanReconcileBatchSize);
  const cursor = churches.length < scanReconcileBatchSize ? "" : churches.at(-1)!;
  await sql`update assignmentLocks set owner=${cursor} where lockKey=${key}`.execute(directory);
  return churches;
}

// A tenant scan visits every active church through the relay, so a full pass
// can outlast the Lambda. Under a deadline a scan stops starting churches, saves
// where it stopped and the next run resumes there instead of timing out.
const scanDeadline = new AsyncLocalStorage<{ deadline: number; run?: ScanRun }>();
export const withScanDeadline = <T>(deadline: number, action: () => Promise<T>, run?: ScanRun) => scanDeadline.run({ deadline, run }, action);

export const scanDeadlineAt = () => scanDeadline.getStore()?.deadline;

// One timer event and its Lambda retries. Each scan makes a single pass over the
// churches for the event: a retry continues that pass and skips finished scans.
export interface ScanRun { id: string; unfinished: string[] }
interface ScanPass { id: string; start: string; last: string; done: boolean }

/**
 * The churches this attempt still has to visit, or undefined when the event's pass is finished.
 * Churches must be in binary order. The list can change between attempts (a church with nothing
 * left to do drops out), so the place is found by comparing IDs, never by looking one up.
 */
export function continuePass(churches: string[], saved: ScanPass | undefined, id: string): { pass: ScanPass; churches: string[] } | undefined {
  if (saved?.id !== id) {
    // A new event starts where an unfinished earlier pass stopped.
    const start = !saved || saved.done ? "" : saved.last || saved.start;
    return { pass: { id, start, last: "", done: false }, churches: resumeOrder(churches, start) };
  }
  if (saved.done) return undefined;
  const { start, last } = saved;
  if (!last) return { pass: saved, churches: resumeOrder(churches, start) };
  const wrapped = churches.filter((church) => church <= start);
  return {
    pass: saved,
    churches: last > start ? [...churches.filter((church) => church > last), ...wrapped] : wrapped.filter((church) => church > last)
  };
}

/** True when this event already visited every church for the scan. */
export async function passFinished(scan: string, run?: ScanRun): Promise<boolean> {
  const pass = run && await loadPass(scan);
  return pass?.id === run?.id && !!pass?.done;
}

async function loadPass(scan: string): Promise<ScanPass | undefined> {
  const { rows } = await sql<{ owner: string }>`select owner from assignmentLocks where lockKey=${"timer:scan-pass:" + scan}`
    .execute(demoStore().directory("doing"));
  return rows[0] ? JSON.parse(rows[0].owner) : undefined;
}

async function savePass(scan: string, pass: ScanPass) {
  await sql`insert into assignmentLocks (lockKey, owner, expiresAt) values (${"timer:scan-pass:" + scan}, ${JSON.stringify(pass)}, unixepoch() + 172800)
    on conflict(lockKey) do update set owner=excluded.owner, expiresAt=excluded.expiresAt`.execute(demoStore().directory("doing"));
}

/** True for the first attempt of an event to ask, so a retry does not repeat a global job. */
export async function claimForRun(job: string, run?: ScanRun): Promise<boolean> {
  if (!run || !productionDirectorySqliteEnabled()) return true;
  const { numAffectedRows } = await sql`
    insert into assignmentLocks (lockKey, owner, expiresAt) values (${"timer:run-once:" + job}, ${run.id}, unixepoch() + 172800)
    on conflict(lockKey) do update set owner=excluded.owner, expiresAt=excluded.expiresAt
    where assignmentLocks.owner <> excluded.owner
  `.execute(demoStore().directory("doing"));
  return numAffectedRows === 1n;
}

async function scanCursor(scan: string): Promise<string> {
  const { rows } = await sql<{ owner: string }>`select owner from assignmentLocks where lockKey=${"timer:scan-cursor:" + scan}`
    .execute(demoStore().directory("doing"));
  return rows[0]?.owner || "";
}

async function saveScanCursor(scan: string, cursor: string) {
  const directory = demoStore().directory("doing");
  const key = "timer:scan-cursor:" + scan;
  if (!cursor) {
    await sql`delete from assignmentLocks where lockKey=${key}`.execute(directory);
    return;
  }
  // Expire after a day so a dropped or renamed job leaves nothing behind.
  await sql`insert into assignmentLocks (lockKey, owner, expiresAt) values (${key}, ${cursor}, unixepoch() + 86400)
    on conflict(lockKey) do update set owner=excluded.owner, expiresAt=excluded.expiresAt`.execute(directory);
}

/** Start after the saved cursor and wrap around, so every church is reached across runs. */
export function resumeOrder(churches: string[], cursor: string): string[] {
  if (!cursor) return churches;
  const start = churches.findIndex((church) => church > cursor);
  return start <= 0 ? churches : [...churches.slice(start), ...churches.slice(0, start)];
}

// A timer tick carries no deliveries. Each sweep reads all outstanding work.
// When a previous sweep is still running, let the next tick pick up new work
// instead of starting another full scan and a cascade of asynchronous retries.
export async function runWebhookSweep(remainingMs: number, action: () => Promise<void>): Promise<void> {
  if (!productionDirectorySqliteEnabled()) return action();
  const directory = demoStore().directory("doing");
  const owner = randomUUID();
  const seconds = Math.ceil(remainingMs / 1000) + 10;
  const { numAffectedRows } = await sql`
    insert into assignmentLocks (lockKey, owner, expiresAt)
    values ('timer:webhooks', ${owner}, unixepoch() + ${seconds})
    on conflict(lockKey) do update set owner=excluded.owner, expiresAt=excluded.expiresAt
    where assignmentLocks.expiresAt <= unixepoch()
  `.execute(directory);
  if (numAffectedRows !== 1n) return;
  try {
    await action();
  } finally {
    await sql`delete from assignmentLocks where lockKey='timer:webhooks' and owner=${owner}`.execute(directory);
  }
}

export function runOwnedTenantJob<T>(action: () => Promise<T>, scan = "owned"): Promise<T> {
  return runTenantJob(action, true, scan);
}

export function runTenantJob<T>(action: () => Promise<T>, ownedOnly = false, scan?: string): Promise<T> {
  return withoutChurchAccess(() => scanChurches(action, ownedOnly, scan));
}

async function scanChurches<T>(action: () => Promise<T>, ownedOnly: boolean, scan?: string): Promise<T> {
  const store = demoStore();
  if (!store) return action();

  const errors: Error[] = [];
  let result: T;
  if (!store.sqliteDirectory) {
    try {
      result = await (ownedOnly ? store.run("0", action) : action());
    } catch (cause) {
      errors.push(new Error("Tenant job failed in MySQL", { cause }));
    }
  }

  let churches: string[] = [];
  let reconcileChurches = new Set<string>();
  try {
    const reconcile = await reconciliationBatch(scan);
    reconcileChurches = new Set(reconcile ?? []);
    const scheduled = await store.sqliteChurches(ownedOnly, false, scan);
    churches = [...new Set([...(reconcile ?? []), ...scheduled])];
  } catch (cause) {
    errors.push(new Error("Tenant job could not list active demo churches", { cause }));
  }

  const { deadline, run } = scanDeadline.getStore() ?? {};
  const resumable = !!deadline && !!scan && productionDirectorySqliteEnabled();
  let pass: ScanPass | undefined;
  // Without a church list the pass did not happen; leave it for the retry.
  if (resumable && run && errors.length) run.unfinished.push(scan);
  else if (resumable) {
    // The saved place is compared in JavaScript, so do not rely on the column's collation.
    churches.sort();
    try {
      if (run) {
        const todo = continuePass(churches, await loadPass(scan), run.id);
        if (!todo) return result!;
        pass = todo.pass;
        churches = todo.churches;
      } else {
        churches = resumeOrder(churches, await scanCursor(scan));
      }
    } catch (cause) {
      errors.push(new Error("Tenant job could not read its scan cursor", { cause }));
    }
  }

  let next = 0;
  let last = "";
  const runChurches = async () => {
    while (next < churches.length) {
      if (deadline && Date.now() >= deadline) return;
      const churchId = churches[next++];
      last = churchId;
      try {
        if (scan === "webhookDeliveries" && reconcileChurches.has(churchId)) {
          try {
            const { DeviceRepo } = await import("../../../modules/messaging/repositories/DeviceRepo.js");
            await new DeviceRepo().backfillWebPushRoutes(churchId);
          } catch (cause) {
            errors.push(new Error("Device route backfill failed", { cause }));
          }
        }
        if (ownedOnly) {
          await withActiveOwnedChurch(churchId, async () => {
            if (scan && await store.scanHasNoWork(scan)) return;
            await action();
          });
        } else {
          await withDemoChurch(churchId, async () => {
            if (!store.current()?.sqlite) throw new Error("Demo church assignment changed during tenant job");
            if (scan && await store.scanHasNoWork(scan)) return;
            await action();
          });
        }
      } catch (cause) {
        errors.push(new Error("Tenant job failed for demo church " + churchId, { cause }));
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(sqliteConcurrency, churches.length) }, runChurches));

  if (run) console.info(`[tenantJobs] ${scan} visited ${next} of ${churches.length} churches`);
  if (deadline && next < churches.length) {
    console.warn(`[tenantJobs] ${scan || "scan"} reached its time limit; ${churches.length - next} of ${churches.length} churches wait for the next run`);
    if (resumable) run?.unfinished.push(scan);
  }
  // Keep the saved place when the deadline passed before any church started.
  if (resumable && (next > 0 || !churches.length)) {
    try {
      if (!run) await saveScanCursor(scan, next < churches.length ? last : "");
      else if (pass) await savePass(scan, { ...pass, last: last || pass.last, done: next >= churches.length });
    } catch (cause) {
      errors.push(new Error("Tenant job could not save its scan cursor", { cause }));
    }
  }

  if (errors.length) throw new AggregateError(errors, errors.map((error) => error.message).join("; "));
  return result!;
}
