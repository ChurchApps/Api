import { localDirectory } from "./localSQLite.js";
import { inIronwoodScope } from "./demo/ironwood.js";
import { inPilot } from "./demo/productionPilot.js";
import { productionChurchStorageEnabled, productionDirectorySqliteEnabled } from "./demo/productionChurchStorage.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { Kysely, MysqlDialect } from "kysely";
import { createPool, TypeCastField } from "mysql2";
import { demoDirectorySqliteEnabled, demoStore, modules, registerDemoPool } from "./demo/ChurchStore.js";
import { createDemoDirectoryPool, demoDirectoryLanguage } from "./demo/DemoDirectoryPool.js";
import { demoWebPool, trackDemoSessions } from "./demo/idleMysql.js";
import { DemoDialect } from "./demo/DemoDialect.js";
import { Environment } from "../helpers/Environment.js";

/** Schema for queries over tables chosen at runtime (audit snapshots, batch undo): any table, any column. */
export type DynamicDatabase = Record<string, Record<string, unknown>>;

/** Multi-database Kysely instance manager for API. */
export class KyselyPool {
  private static scope = new AsyncLocalStorage<ReadonlyMap<string, Kysely<unknown>>>();

  static withDatabases<T>(databases: ReadonlyMap<string, Kysely<unknown>>, work: () => Promise<T>) {
    return this.scope.run(databases, work);
  }

  private static instances: Map<string, Kysely<unknown>> = new Map();

  private static getPoolSize(): number {
    if (process.env.CONNECTION_POOL_SIZE) return parseInt(process.env.CONNECTION_POOL_SIZE, 10);
    // Lambda has limited connections — default to 2 per module
    if (process.env.AWS_LAMBDA_FUNCTION_NAME) return 2;
    return 5;
  }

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
    // Scope-specific dialects must stay isolated in the same warm Lambda.
    const tenantBackend = productionChurchStorageEnabled() ? "production" : inIronwoodScope() ? "ironwood" : inPilot() ? "pilot" : "default";
    const backend = local ? "local" : demoDirectory ? "demo-sqlite-directory" : productionDirectory ? "sqlite-directory:" + tenantBackend : tenantBackend;
    const cacheKey = backend + ":" + moduleName;
    let instance = this.instances.get(cacheKey) as Kysely<T> | undefined;

    if (!instance && sqliteDirectory) {
      const pool = createDemoDirectoryPool(local, moduleName, moduleName === "membership" ? demoDirectoryLanguage : undefined);
      const store = demoStore();
      instance = new Kysely<T>({ dialect: store && modules.includes(moduleName) ? new DemoDialect({ pool }, store, moduleName) : new MysqlDialect({ pool }) });
      this.instances.set(cacheKey, instance as Kysely<unknown>);
    }

    if (!instance) {
      const dbConfig = Environment.getDatabaseConfig(moduleName);
      if (!dbConfig) {
        throw new Error(`No database config for module: ${moduleName}`);
      }

      const pool = createPool({
        host: dbConfig.host,
        port: dbConfig.port || 3306,
        database: dbConfig.database,
        user: dbConfig.user,
        password: dbConfig.password,
        connectionLimit: this.getPoolSize(),
        ...(demoWebPool() ? { gracefulEnd: true } : {}),
        connectTimeout: 60000,
        waitForConnections: true,
        queueLimit: 9999,
        enableKeepAlive: true,
        keepAliveInitialDelay: 0,
        charset: "utf8mb4",
        typeCast: function castField(field: TypeCastField, useDefaultTypeCasting: () => unknown) {
          if (field.type === "BIT" && field.length === 1) {
            try {
              const bytes = field.buffer();
              return bytes[0] === 1;
            } catch {
              return false;
            }
          }
          return useDefaultTypeCasting();
        }
      });
      trackDemoSessions(pool);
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
