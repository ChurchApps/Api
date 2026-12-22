import { getDb } from "./index.js";
import { currentAttendanceDb, withAttendanceDb } from "./context.js";

/**
 * Runs `action` in one attendance-database transaction: every getDb() call inside it uses the transaction.
 * Nested calls join the outer transaction. The church's file is locked for writing until it ends, so keep
 * other modules' work (webhooks, gateways) outside.
 */
export async function withAttendanceTransaction<T>(action: () => Promise<T>): Promise<T> {
  if (currentAttendanceDb()) return action();
  return getDb().transaction().execute((trx) => withAttendanceDb({ db: trx, engine: "sqlite" }, action));
}
