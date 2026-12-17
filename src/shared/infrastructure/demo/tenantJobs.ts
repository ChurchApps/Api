import { withoutChurchAccess } from "./churchAccess.js";
import { randomUUID } from "node:crypto";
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

  let next = 0;
  const runChurches = async () => {
    while (next < churches.length) {
      const churchId = churches[next++];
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

  if (errors.length) throw new AggregateError(errors, errors.map((error) => error.message).join("; "));
  return result!;
}
