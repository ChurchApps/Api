import { MysqlAdapter, MysqlIntrospector, MysqlQueryCompiler, Kysely, type CompiledQuery, type DatabaseConnection, type Driver } from "kysely";
import { KyselyPool } from "./KyselyPool.js";
import { demoStore, modules, sharedTable, type ChurchStore } from "./demo/ChurchStore.js";

// Every module's queries on one storage transaction. All of a church's modules live in the same file.
class ChurchTransactionConnection implements DatabaseConnection {
  constructor(private store: ChurchStore, private church: string, private module: string, private tx: string) {}

  async executeQuery<R>(q: CompiledQuery) {
    const table = /\b(?:from|join|update|into)\s+[`"]?(\w+)/i.exec(q.sql)?.[1];
    // The shared directory is a different database, so its writes could not roll back with these.
    if (table && sharedTable(this.module, table)) throw new Error("Cannot use " + table + " in a church transaction");
    return this.store.query<R>(this.church, this.module, q, this.tx);
  }

  async *streamQuery<R>(): AsyncIterableIterator<{ rows: R[] }> {
    throw new Error("Streaming is not supported in a church transaction");
  }
}

/**
 * Runs `work` in one transaction over all modules of the current church: every repo call inside it joins,
 * including nested db.transaction() calls. The storage worker rolls back a transaction left open for 20 seconds
 * and holds the church's other writes meanwhile, so keep `work` to database statements.
 *
 * `beforeCommit` runs outside the transaction once `work` has succeeded, for writes to the shared directory; if it
 * throws, everything rolls back. Without church storage (test doubles) `work` runs directly.
 */
export async function withChurchTransaction<T>(work: () => Promise<T>, beforeCommit?: (result: T) => Promise<void>): Promise<T> {
  const store = demoStore();
  const active = store?.current();
  if (!store || !active?.sqlite) {
    const result = await work();
    await beforeCommit?.(result);
    return result;
  }
  const { church } = active;
  const { id } = await store.call({ op: "begin", church });
  if (!id) throw new Error("Missing church transaction");
  let nestedFailure = false;
  const databases = new Map(modules.map((module) => {
    const connection = new ChurchTransactionConnection(store, church, module, id);
    const driver: Driver = {
      init: async () => undefined,
      acquireConnection: async () => connection,
      releaseConnection: async () => undefined,
      beginTransaction: async () => undefined,
      commitTransaction: async () => undefined,
      // A nested transaction cannot be undone on its own.
      rollbackTransaction: async () => { nestedFailure = true; },
      destroy: async () => undefined
    };
    return [
      module, new Kysely<unknown>({
        dialect: {
          createAdapter: () => new MysqlAdapter(),
          createDriver: () => driver,
          createIntrospector: (db) => new MysqlIntrospector(db),
          createQueryCompiler: () => new MysqlQueryCompiler()
        }
      })
    ] as const;
  }));
  let result: T;
  try {
    result = await KyselyPool.withDatabases(databases, work);
    if (nestedFailure) throw new Error("A nested transaction failed");
    await beforeCommit?.(result);
  } catch (e) {
    await store.call({ op: "rollback", church, tx: id }).catch((err) => console.error("Church transaction rollback failed; it will expire:", err));
    throw e;
  }
  await store.call({ op: "commit", church, tx: id });
  return result;
}
