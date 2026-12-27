import { MysqlDialect, type MysqlDialectConfig, type Driver, type CompiledQuery, type DatabaseConnection, type TransactionSettings } from "kysely";
import { sharedTable, type ChurchStore } from "./ChurchStore.js";
import { inPilot, reservedPilot } from "./productionPilot.js";
import { MissingChurchScope } from "./MissingChurchScope.js";

const directoryRoleTables = new Set(["roles", "rolemembers", "rolepermissions"]);

// Registered controllers use the authenticated church. For public lookups and jobs
// without a principal, read only the server's bound churchId, never a church header.
function target(q: CompiledQuery) {
  const text = q.sql.replace(/'(?:''|\\.|[^'])*'|"(?:""|\\.|[^"])*"|\/\*[\s\S]*?\*\//g, "''").replaceAll("`", "");
  const table = /\b(?:from|join|update|into)\s+([\w.]+)/i.exec(text)?.[1];
  if (!table) return {};
  const insert = /\binto\s+\w+\s*\(([^)]+)\)\s*values\s*\(([^)]+)\)/i.exec(text);
  let param: number | undefined;
  if (insert) {
    const pos = insert[1].split(",").findIndex((s) => s.trim().toLowerCase() === "churchid");
    if (pos >= 0) param = insert[2].split(",").slice(0, pos).join().split("?").length - 1;
  } else {
    const where = /\bchurchId\s*=\s*\?/i.exec(text);
    if (where) param = text.slice(0, where.index).split("?").length - 1;
  }
  const bound = q.parameters[param];
  return { table, church: typeof bound === "string" ? bound : undefined };
}

class DemoConnection implements DatabaseConnection {
  private directory?: DatabaseConnection;
  private tx?: { church: string; id: string };
  private inDirectoryTransaction = false;
  constructor(
    private driver: Driver,
    private store: ChurchStore,
    private module: string
  ) {}
  private async original() {
    return (this.directory ??= await this.driver.acquireConnection());
  }
  async executeQuery<R>(q: CompiledQuery) {
    const { table, church } = target(q);
    if (table && !sharedTable(this.module, table)) {
      if (reservedPilot(church) && !inPilot()) throw Error("Internal church");
      const active = this.store.current();
      // "0" is the explicit shared-directory scope. Callers operating on
      // another church must switch scopes before selecting a tenant table.
      if (active?.church && active.church !== "0" && church && church !== active.church) {
        throw new Error("Bound church differs from the current church");
      }
      const id = active?.church || church;
      const placement = id && await this.store.placement(id);
      if (placement && placement.sqlite && !sharedTable(this.module, table, placement.owned)) {
        if (this.inDirectoryTransaction || (this.tx && this.tx.church !== id)) throw new Error("Cannot mix transaction backends");
        return this.store.query<R>(id, this.module, q, this.tx?.id);
      }
      const serverRole = this.module === "membership" && directoryRoleTables.has(table.toLowerCase())
        && (active?.church === "0" || active?.church === "" || church === "0") && (!church || church === "0");
      const pendingScreen = (this.module === "messaging" || this.module === "membership") && table.toLowerCase() === "devices"
        && active?.church === "0" && (!church || church === "0");
      if (this.store.sqliteDirectory && !serverRole && !pendingScreen) {
        throw new MissingChurchScope();
      }
    }
    if (this.tx) throw new Error("Cannot mix transaction backends");
    return (await this.original()).executeQuery<R>(q);
  }
  async *streamQuery<R>(q: CompiledQuery, chunkSize: number) {
    const result = await this.executeQuery<R>(q);
    for (let i = 0; i < result.rows.length; i += Math.max(1, chunkSize)) yield { rows: result.rows.slice(i, i + chunkSize) };
  }
  async begin(settings: TransactionSettings) {
    const active = this.store.current();
    if (active?.sqlite) {
      const { id } = await this.store.call({ op: "begin", church: active.church });
      if (!id) throw new Error("Missing demo transaction");
      this.tx = { church: active.church, id };
    } else {
      await this.driver.beginTransaction(await this.original(), settings);
      this.inDirectoryTransaction = true;
    }
  }
  async finish(commit: boolean) {
    if (this.tx) {
      const { church, id } = this.tx;
      this.tx = undefined;
      await this.store.call({ op: commit ? "commit" : "rollback", church, tx: id });
    } else if (this.inDirectoryTransaction) {
      if (commit) await this.driver.commitTransaction(this.directory);
      else await this.driver.rollbackTransaction(this.directory);
      this.inDirectoryTransaction = false;
    }
  }
  async release() {
    if (this.directory) await this.driver.releaseConnection(this.directory);
  }
}

export class DemoDialect extends MysqlDialect {
  constructor(
    config: MysqlDialectConfig,
    private readonly store: ChurchStore,
    private readonly module: string
  ) {
    super(config);
  }
  override createDriver(): Driver {
    const driver = super.createDriver();
    return {
      init: () => driver.init(),
      acquireConnection: async () => new DemoConnection(driver, this.store, this.module),
      releaseConnection: (connection: DemoConnection) => connection.release(),
      beginTransaction: (connection: DemoConnection, settings) => connection.begin(settings),
      commitTransaction: (connection: DemoConnection) => connection.finish(true),
      rollbackTransaction: (connection: DemoConnection) => connection.finish(false),
      destroy: () => driver.destroy()
    };
  }
}
