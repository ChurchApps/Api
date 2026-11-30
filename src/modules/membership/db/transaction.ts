import { getDb } from "./index.js";
import { currentMembershipTransaction, runInMembershipTransaction } from "./context.js";

/**
 * Runs `action` in one membership-database transaction: every getDb() call inside it uses the transaction.
 * Nested calls join the outer transaction. A db without transaction() (the in-memory test double) runs
 * the action directly.
 */
export async function withMembershipTransaction<T>(action: () => Promise<T>): Promise<T> {
  if (currentMembershipTransaction()) return action();
  const db = getDb() as unknown as { transaction?: () => { execute: <R>(fn: (trx: unknown) => Promise<R>) => Promise<R> } };
  if (typeof db?.transaction !== "function") return action();
  return db.transaction().execute((trx) => runInMembershipTransaction(trx as ReturnType<typeof getDb>, action));
}

export function isDuplicateEntry(e: unknown): boolean {
  const err = e as { code?: string; errno?: number } | null;
  return err?.code === "ER_DUP_ENTRY" || err?.errno === 1062;
}

export function isMissingTable(e: unknown): boolean {
  const err = e as { code?: string; errno?: number } | null;
  return err?.code === "ER_NO_SUCH_TABLE" || err?.errno === 1146;
}

/** Retries `action` when it fails with a unique-key collision (a concurrent writer won the race). */
export async function retryOnDuplicate<T>(action: () => Promise<T>, attempts = 5): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await action();
    } catch (e) {
      if (!isDuplicateEntry(e) || i >= attempts) throw e;
    }
  }
}
