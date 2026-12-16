import { localDirectory } from "./localSQLite.js";
import { inIronwoodScope } from "./demo/ironwood.js";
import { inPilot } from "./demo/productionPilot.js";
import { productionChurchStorageEnabled, productionDirectorySqliteEnabled } from "./demo/productionChurchStorage.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { Kysely, MysqlDialect } from "kysely";
import { demoDirectorySqliteEnabled, demoStore, modules, registerDemoPool } from "./demo/ChurchStore.js";
import { createDemoDirectoryPool, demoDirectoryLanguage } from "./demo/DemoDirectoryPool.js";
import { DemoDialect } from "./demo/DemoDialect.js";

/** Schema for queries over tables chosen at runtime (audit snapshots, batch undo): any table, any column. */
export type DynamicDatabase = Record<string, Record<string, unknown>>;

/** Multi-database Kysely instance manager for API. */
export class KyselyPool {
  private static scope = new AsyncLocalStorage<ReadonlyMap<string, Kysely<unknown>>>();

  static withDatabases<T>(databases: ReadonlyMap<string, Kysely<unknown>>, work: () => Promise<T>) {
    return this.scope.run(databases, work);
  }

  private static instances: Map<string, Kysely<unknown>> = new Map();

  static getDb<T>(moduleName: string): Kysely<T> {
    const productionDirectory = productionDirectorySqliteEnabled();
    const demoDirectory = demoDirectorySqliteEnabled();
    const local = localDirectory();
    const sqliteDirectory = productionDirectory || demoDirectory || !!local;
    const scope = this.scope.getStore();
    if (scope) {
      const db = scope?.get(moduleName);
      if (!db) throw new Error("Missing database scope for " + moduleName);
      return db as Kysely<T>;
    }
    if (!sqliteDirectory) throw new Error("SQLite directory is not configured");
    // Scope-specific dialects must stay isolated in the same warm Lambda.
    const tenantBackend = productionChurchStorageEnabled() ? "production" : inIronwoodScope() ? "ironwood" : inPilot() ? "pilot" : "default";
    const backend = local ? "local" : demoDirectory ? "demo-sqlite-directory" : productionDirectory ? "sqlite-directory:" + tenantBackend : tenantBackend;
    const cacheKey = backend + ":" + moduleName;
    let instance = this.instances.get(cacheKey) as Kysely<T> | undefined;

    if (!instance) {
      // Keep the wire SQL grammar used by both SQLite workers. No network database pool.
      const pool = createDemoDirectoryPool(local, moduleName, moduleName === "membership" ? demoDirectoryLanguage : undefined);
      const store = demoStore();
      instance = new Kysely<T>({ dialect: store && modules.includes(moduleName) ? new DemoDialect({ pool }, store, moduleName) : new MysqlDialect({ pool }) });
      this.instances.set(cacheKey, instance as Kysely<unknown>);
    }

    return instance;
  }

  static async destroyAll(): Promise<void> {
    for (const instance of this.instances.values()) {
      await instance.destroy();
    }
    this.instances.clear();
  }
}

registerDemoPool((module) => KyselyPool.getDb(module));
