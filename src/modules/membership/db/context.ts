import { AsyncLocalStorage } from "node:async_hooks";
import type { Kysely } from "kysely";
import type { MembershipDatabase } from "./DatabaseTypes.js";

// The open transaction for the current async call chain, so repos calling getDb() inside
// withMembershipTransaction() all run on the same connection.
const transactionContext = new AsyncLocalStorage<Kysely<MembershipDatabase>>();

export function currentMembershipTransaction(): Kysely<MembershipDatabase> | undefined {
  return transactionContext.getStore();
}

export function runInMembershipTransaction<T>(trx: Kysely<MembershipDatabase>, action: () => Promise<T>): Promise<T> {
  return transactionContext.run(trx, action);
}
