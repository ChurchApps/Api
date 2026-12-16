import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { productionDirectorySqliteEnabled } from "./productionChurchStorage.js";
import { demoStore, withDemoChurch } from "./ChurchStore.js";
import { withActiveOwnedChurch } from "./ownedRoutes.js";

const sqliteConcurrency = 3;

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

export function runOwnedTenantJob<T>(action: () => Promise<T>): Promise<T> {
  return runTenantJob(action, true, "owned");
}

export async function runTenantJob<T>(action: () => Promise<T>, ownedOnly = false, scan?: string): Promise<T> {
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
  try {
    churches = await store.sqliteChurches(ownedOnly, false, scan);
  } catch (cause) {
    errors.push(new Error("Tenant job could not list active demo churches", { cause }));
  }

  let next = 0;
  const runChurches = async () => {
    while (next < churches.length) {
      const churchId = churches[next++];
      try {
        if (ownedOnly) {
          await withActiveOwnedChurch(churchId, action);
        } else {
          await withDemoChurch(churchId, async () => {
            if (!store.current()?.sqlite) throw new Error("Demo church assignment changed during tenant job");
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
