import { signingSlot, storageRelay } from "./storageSigning.js";
import { localDirectory } from "../localSQLite.js";
import { directoryNames, directoryTables } from "./directoryTables.js";
import { demoTenantLayout } from "./demoTenantLayout.js";
import { emptyScanCacheSeconds, emptyScanTables, scanTables } from "./inactive.js";
import { discoverIronwood, inIronwoodScope, ironwoodEnvelope, ironwoodId, ironwoodRuntime, isIronwood } from "./ironwood.js";
import { productionChurchEnvelope, productionChurchStorageEnabled, productionDirectorySqliteEnabled } from "./productionChurchStorage.js";
import { inPilot, pilotChurch, pilotEnvelope, reservedPilot } from "./productionPilot.js";
import { sqliteSql } from "./sqliteSql.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { createRequire } from "node:module";
import { sql, type Kysely, type CompiledQuery, type QueryResult } from "kysely";

export const modules = ["membership", "attendance", "doing", "giving", "content", "messaging"];
// The first pilot left these in the directory. Never infer a cutover from an
// additive schema upgrade: only the sqlite2 registry entry transfers ownership.
export const ownershipTables = new Set("roles rolemembers rolepermissions memberpermissions apikeys domains sites webhookdeliveries webhooks".split(" "));
const shared: Record<string, Set<string>> = {
  membership: new Set(
    (
      "churches users userMfa userChurches " +
      "accessLogs loginAttempts oAuthDeviceCodes oAuthCodes oAuthRelaySessions oAuthClients oAuthTokens " +
      "clientErrors jobRuns usageTrends directoryLayouts " + Object.values(directoryNames).join(" ")
    )
      .toLowerCase()
      .split(" ")
  ),
  content: new Set("songdetails songdetaillinks biblelookups bibleversetexts bibleverses biblechapters biblebooks bibletranslations".split(" ")),
  doing: new Set(["assignmentlocks"]),
  messaging: new Set(["connections", "blockedips"])
};

export function sharedTable(module: string, table: string, owned = true) {
  return (!owned && module === "membership" && ownershipTables.has(table.toLowerCase())) || !modules.includes(module) || shared[module]?.has(table.toLowerCase()) || table.toLowerCase().startsWith("kysely_migration");
}

export function demoStorageEnabled() {
  return (
    process.env.STAGE === "demo" &&
    process.env.ENVIRONMENT === "demo" &&
    process.env.AWS_REGION === "us-east-2" &&
    /^api-demo-/.test(process.env.AWS_LAMBDA_FUNCTION_NAME || "")
  );
}

export function demoDirectorySqliteEnabled() {
  if (process.env.DEMO_DIRECTORY_SQLITE !== "1") return false;
  if (!demoStorageEnabled()) throw new Error("SQLite directory requires a deployed demo function");
  return true;
}

interface Column {
  tbl: string;
  name: string;
  kind: string;
  required: number;
  pk: number;
  def: string | null;
}
interface Index {
  tbl: string;
  isUnique: number;
  cols: string;
}
type Db = Kysely<unknown>;
type Connection = { send: (command: unknown, options: { abortSignal: AbortSignal }) => Promise<{ FunctionError?: string; Payload?: Uint8Array }> };
type Lambda = {
  LambdaClient: new (options: { region: string; maxAttempts: number }) => Connection;
  InvokeCommand: new (input: { FunctionName: string; Payload: Uint8Array }) => unknown;
};
interface Reply {
  ok: boolean;
  church: string;
  code?: string;
  digest?: string;
  id?: string;
  rows?: Record<string, unknown>[];
  changes?: number;
  types?: Record<string, string>;
}
export type Request = { token?: string; digest?: string; op: string; church: string; tx?: string; layout?: unknown[]; module?: string; sql?: string; args?: unknown[] };
interface SqliteDirectoryOptions {
  sqliteDirectory: true;
  layout: unknown[] | (() => Promise<unknown[]>);
}
let client: Connection;
const transports = {
  demo: {
    name: "api-demo-church-store",
    envelope: (input: Request) => {
      if (!demoStorageEnabled()) throw Error("Invalid remote storage context");
      return input;
    }
  },
  production: { name: "api-Prod-church-store:1", envelope: productionChurchEnvelope },
  ironwood: { name: "api-Prod-ironwood-store:1", envelope: ironwoodEnvelope },
  pilot: { name: "api-Prod-church-pilot:1", envelope: pilotEnvelope }
};
async function invoke(input: Request, target: keyof typeof transports = "demo"): Promise<Reply> {
  const { name, envelope } = transports[target];
  // Keep existing callers on their pinned versions. Only a placed legacy
  // numeric church needs the new relay.
  const legacy = target === "production" && ["archive", "reactivate"].includes(input.op) ? "api-Prod-church-store:lifecycle"
    : target === "production" && input.church.length <= 3 && input.church.length !== 2 ? "api-Prod-church-store:4"
      : target === "production" && input.church.length === 2 ? "api-Prod-church-store:3"
        : target === "production" && input.church.length === 8 ? "api-Prod-church-store:2" : name;
  const relay = target === "demo" || signingSlot() === "legacy" ? legacy
    : storageRelay(target === "pilot" ? "church-pilot" : target === "ironwood" ? "ironwood-store" : "church-store");
  const payload = Buffer.from(JSON.stringify(envelope(input)));
  // Load the Node Lambda runtime's SDK only for requests using remote storage. Never replay a write on transport failure.
  const sdk = createRequire(import.meta.url)("@aws-sdk/client-lambda") as Lambda;
  client ??= new sdk.LambdaClient({ region: "us-east-2", maxAttempts: 1 });
  const result = await client.send(
    new sdk.InvokeCommand({
      FunctionName: relay,
      Payload: payload
    }),
    { abortSignal: AbortSignal.timeout(12000) }
  );
  if (result.FunctionError || !result.Payload) throw new Error("Demo church storage unavailable");
  return JSON.parse(Buffer.from(result.Payload).toString("utf8"));
}

export class ChurchStore {
  private readonly scope = new AsyncLocalStorage<{ church: string; sqlite: boolean; owned: boolean; inactive?: boolean; cold?: boolean }>();
  constructor(
    private readonly database: (module: string) => Db,
    private readonly transport = invoke,
    private readonly directoryOptions?: SqliteDirectoryOptions
  ) {}

  get sqliteDirectory() {
    return this.directoryOptions?.sqliteDirectory === true;
  }

  directory(module = "membership") {
    return this.database(module);
  }

  current() {
    return this.scope.getStore();
  }

  async placement(church: string) {
    const current = this.current();
    if (current && current.church === church) return current;
    const mysql = { church, sqlite: false, owned: false };
    if (!church || church === "0") return mysql;
    const collation = this.sqliteDirectory ? sql`NOCASE` : sql`ascii_general_ci`;
    const cold = this.sqliteDirectory ? sql`, exists(select 1 from ${directoryTables.routes} r where r.kind='cold' and r.routeKey=${directoryTables.assignments}.churchId) as cold` : sql``;
    const { rows } = await sql<{ churchId: string; engine: string; cold?: number }>`select churchId, engine ${cold} from ${directoryTables.assignments} where churchId COLLATE ${collation}=${church}`.execute(
      this.database("membership")
    );
    if (!rows.length) {
      if (this.sqliteDirectory) throw new Error("Missing SQLite storage assignment for church " + church);
      return mysql;
    }
    const supportedEngines = this.sqliteDirectory ? ["sqlite2"] : ["sqlite", "sqlite2"];
    if (rows.length !== 1 || !supportedEngines.includes(rows[0].engine) || rows[0].churchId !== church) throw new Error("Unknown demo church storage assignment");
    return { church, sqlite: true, owned: rows[0].engine === "sqlite2", ...(rows[0].cold ? { cold: true } : {}) };
  }

  async assigned(church: string) {
    return (await this.placement(church)).sqlite;
  }

  async owns(church: string) {
    return (await this.placement(church)).owned;
  }

  allowsRegistrationEngine(engine: string) {
    return this.sqliteDirectory ? engine === "sqlite2" : ["mysql", "sqlite", "sqlite2"].includes(engine);
  }

  async ownedChurches(includeArchived = false) {
    return this.sqliteChurches(true, includeArchived);
  }

  async sqliteChurches(ownedOnly = false, includeArchived = false, _scan?: string) {
    const { rows } = await sql<{churchId: string}>`select s.churchId from ${directoryTables.assignments} s join churches c on c.id=s.churchId
      where s.engine in ('sqlite','sqlite2') ${ownedOnly || this.sqliteDirectory ? sql`and s.engine='sqlite2'` : sql``}
      ${this.sqliteDirectory ? sql`and not exists(select 1 from ${directoryTables.routes} where kind='cold' and routeKey=s.churchId)` : sql``}
      ${includeArchived ? sql`` : sql`and c.archivedDate is null`} order by s.churchId`.execute(this.directory());
    return rows.map(row => row.churchId);
  }

  async sqliteChurchBatch(afterChurch = "", limit = 100) {
    const churches = await this.sqliteChurches(true, false);
    return churches.filter(church => church > afterChurch).slice(0, Math.max(1, Math.min(500, Math.trunc(limit))));
  }

  async run<T>(church: string, fn: () => Promise<T>) {
    return this.scope.run(await this.placement(church), fn);
  }

  // Only for a newly provisioned file before publishing the assignment.
  async runOwned<T>(church: string, fn: () => Promise<T>) {
    if (!/^[A-Za-z0-9_-]{11}$/.test(church)) throw new Error("Invalid demo church ID");
    return this.scope.run({ church, sqlite: true, owned: true }, fn);
  }

  private async schema(module: string, owned: boolean) {
    const db = this.database(module);
    const { rows: columns } = await sql<Column>`select c.table_name as tbl, c.column_name as name, c.data_type as kind,
      c.is_nullable='NO' as required, c.column_key='PRI' as pk, c.column_default as def
      from information_schema.columns c where c.table_schema=database()
      and exists (select 1 from information_schema.columns k where k.table_schema=c.table_schema and k.table_name=c.table_name and k.column_name='churchId')
      order by c.table_name,c.ordinal_position`.execute(db);
    const { rows: indexes } = await sql<Index>`select table_name as tbl, 1-non_unique as isUnique,
      group_concat(column_name order by seq_in_index) as cols from information_schema.statistics
      where table_schema=database() and index_name!='PRIMARY' group by table_name,index_name,non_unique`.execute(db);
    const names = [...new Set(columns.map((c) => c.tbl))].filter((name) => !sharedTable(module, name, owned));
    if (!names.length) throw new Error("Missing demo schema for " + module);
    return names.map((name) => ({
      module,
      name,
      columns: columns.filter((c) => c.tbl === name),
      indexes: indexes.filter((i) => i.tbl === name && i.cols).map((i) => ({ unique: Boolean(i.isUnique), columns: i.cols.split(",") }))
    }));
  }

  async call(input: Request) {
    const reply = await this.transport(input);
    if (!reply.ok || reply.church !== input.church) {
      throw Object.assign(new Error("Demo church storage error: " + input.op), { code: reply.code || "SQLITE_ERROR" });
    }
    return reply;
  }

  async provision(church: string, owned = true) {
    if (!/^[A-Za-z0-9_-]{11}$/.test(church)) throw new Error("Invalid demo church ID");
    if (this.sqliteDirectory && !owned) throw new Error("SQLite directory requires owned church storage");
    const storedLayout = this.directoryOptions?.layout;
    const layout = typeof storedLayout === "function" ? await storedLayout()
      : storedLayout ?? (await Promise.all(modules.map((m) => this.schema(m, owned)))).flat();
    await this.call({ op: "create", church, layout });
  }

  async query<R>(church: string, module: string, q: CompiledQuery, tx?: string): Promise<QueryResult<R>> {
    const args = q.parameters.map((value) => {
      // mysql2 and DateHelper use the API process's local calendar, including
      // all-day events. Lambda is UTC. A local developer may be in another zone.
      if (value instanceof Date) return new Date(value.getTime() - value.getTimezoneOffset() * 60000).toISOString().slice(0, 19).replace("T", " ");
      if (typeof value === "boolean") return Number(value);
      if (typeof value === "bigint") return String(value);
      if (typeof value === "object" && value !== null) return JSON.stringify(value);
      return value ?? null;
    });
    const statement = sqliteSql(q.sql);
    const reply = await this.call({ op: "query", church, module, sql: statement, args, tx });
    const rows = reply.rows || [];
    for (const row of rows) {
      for (const [key, kind] of Object.entries(reply.types || {})) {
        const value = row[key];
        if (value == null) continue;
        if (kind === "bit") row[key] = Boolean(value);
        if (kind === "json" && typeof value === "string") row[key] = JSON.parse(value);
        if (["date", "datetime", "timestamp"].includes(kind) && typeof value === "string") {
          row[key] = new Date(value.length === 10 ? value + "T00:00:00" : value.replace(" ", "T"));
        }
      }
    }
    const n = reply.changes === undefined ? undefined : BigInt(reply.changes);
    return { rows: rows as R[], numAffectedRows: n, numChangedRows: n };
  }

  /** True when an empty-table negative cache safely excludes this church from a scan. */
  async scanHasNoWork(scan: string): Promise<boolean> {
    if (!this.sqliteDirectory || !productionDirectorySqliteEnabled() || !Object.hasOwn(emptyScanTables, scan)) return false;
    const scope = this.current();
    if (!scope?.sqlite || !scope.church) return false;
    const key = `${scope.church}/${scan}`;
    const directory = this.directory("membership");
    const probe = async () => {
      // Include future work as well as currently due work. A timer crossing
      // a deadline must never require a new write to make a row visible.
      if (scan === "webhookDeliveries") {
        return !(await sql`SELECT 1 FROM webhookDeliveries WHERE status IN ('pending','failed') LIMIT 1`.execute(this.database("membership"))).rows.length;
      }
      if (scan === "workflowSnoozed") {
        return !(await sql`SELECT 1 FROM tasks WHERE workflowId IS NOT NULL AND status='Open'
          AND (snoozedUntil IS NOT NULL OR assignmentId IS NOT NULL)
          UNION ALL SELECT 1 FROM assignments WHERE confirmationWorkflowId IS NOT NULL AND status='Unconfirmed'
          LIMIT 1`.execute(this.database("doing"))).rows.length;
      }
      if (scan === "scanReminders") {
        return !(await sql`SELECT 1 FROM reminderDefinitions UNION ALL SELECT 1 FROM reminderOccurrences LIMIT 1`.execute(this.database("messaging"))).rows.length;
      }
      return false;
    };
    try {
      if (!await probe()) return false;
      // Publish after a negative result and verify again to cover a racing write.
      const expires = Math.floor(Date.now() / 1000) + emptyScanCacheSeconds[scan];
      await sql`INSERT INTO ${directoryTables.routes}(kind,routeKey,churchId,entityId) VALUES('emptyScan',${key},${scope.church},${String(expires)})
        ON CONFLICT(kind,routeKey) DO UPDATE SET churchId=excluded.churchId,entityId=excluded.entityId`.execute(directory);
      if (await probe()) return true;
      await sql`DELETE FROM ${directoryTables.routes} WHERE kind='emptyScan' AND routeKey=${key}`.execute(directory);
      return false;
    } catch {
      await sql`DELETE FROM ${directoryTables.routes} WHERE kind='emptyScan' AND routeKey=${key}`.execute(directory).catch((_: unknown): void => undefined);
      return false;
    }
  }
}

let store: ChurchStore | undefined;
let sqliteDirectoryStore: ChurchStore | undefined;
let local: ChurchStore | undefined;
let pilot: ChurchStore | undefined;
let ironwood: ChurchStore | undefined;
let production: ChurchStore | undefined;

class ProductionChurchStore extends ChurchStore {
  private touchedScans = new Map<string, { church: string; scans: string[] }>();
  override get sqliteDirectory() {
    return productionDirectorySqliteEnabled();
  }

  async placement(church: string) {
    if (reservedPilot(church)) throw Error("Internal church");
    if (isIronwood(church) && church !== ironwoodId) throw Error("Noncanonical Ironwood ID");
    const current = this.current();
    if (current && current.church === church) return current;
    const mysql = { church, sqlite: false, owned: false };
    if (!church || church === "0") return mysql;
    const sqliteDirectory = this.sqliteDirectory;
    const collation = sqliteDirectory ? sql`NOCASE` : sql`ascii_general_ci`;
    const { rows } = await sql<{ churchId: string; engine: string; inactive?: number; cold?: number }>`select s.churchId, s.engine,
      exists(select 1 from ${directoryTables.routes} a where a.kind='cold' and a.routeKey=s.churchId) as cold,
      exists(select 1 from ${directoryTables.routes} i where i.kind='inactive' and i.routeKey=s.churchId) as inactive
      from ${directoryTables.assignments} s where s.churchId COLLATE ${collation}=${church.trim()}`.execute(this.directory());
    if (!rows.length) {
      if (sqliteDirectory) throw new Error("Missing SQLite storage assignment for church " + church);
      return mysql;
    }
    if (rows.length !== 1 || rows[0].churchId !== church || !/^(?:[1-9][0-9]{0,2}|[A-Za-z0-9_-]{8}(?:[A-Za-z0-9_-]{3})?)$/.test(church)) {
      throw Error("Noncanonical production church storage assignment");
    }
    if (rows[0].engine !== "sqlite2") {
      const name = isIronwood(church) ? "Ironwood Church" : "Church";
      throw Object.assign(Error(name + " storage is temporarily paused"), { statusCode: 503 });
    }
    return { church, sqlite: true, owned: true, ...(rows[0].inactive ? { inactive: true } : {}), ...(rows[0].cold ? { cold: true } : {}) };
  }

  async sqliteChurches(_ownedOnly = false, includeArchived = false, scan?: string) {
    if (!scan || !Object.hasOwn(scanTables, scan)) {
      return (await super.sqliteChurches(true, includeArchived)).filter((church) => !reservedPilot(church));
    }
    // Existing migration receipts use "owned" for the combined webhook/domain scan.
    const hint = scan === "webhookDeliveries" ? "owned" : scan;
    const scanKey = this.sqliteDirectory ? sql`(s.churchId || '/' || ${hint}) COLLATE BINARY`
      : sql`concat(convert(s.churchId using utf8mb4) collate utf8mb4_bin,'/',${hint})`;
    const { rows } = await sql<{ churchId: string }>`
      select s.churchId from ${directoryTables.assignments} s join churches c on c.id=s.churchId
      where s.engine='sqlite2' ${includeArchived ? sql`` : sql`and c.archivedDate is null`}
        and not exists(select 1 from ${directoryTables.routes} where kind='cold' and routeKey=s.churchId)
        and (not exists(select 1 from ${directoryTables.routes} i where i.kind='inactive' and i.routeKey=s.churchId)
          or exists(select 1 from ${directoryTables.routes} a where a.kind='scan' and a.routeKey=${scanKey}))
        ${this.sqliteDirectory && Object.hasOwn(emptyScanTables, scan) ? sql`and not exists(select 1 from ${directoryTables.routes} n where n.kind='emptyScan'
          and n.routeKey=(s.churchId || '/' || ${scan}) COLLATE BINARY and CAST(n.entityId AS INTEGER)>unixepoch())` : sql``}
      order by s.churchId`.execute(this.directory());
    return rows.map(row => row.churchId).filter(church => !reservedPilot(church));
  }

  // Bounded, durable cursor page for low frequency scan-hint reconciliation.
  async sqliteChurchBatch(afterChurch = "", limit = 100) {
    const batchSize = Math.max(1, Math.min(500, Math.trunc(limit)));
    const { rows } = await sql<{ churchId: string }>`select s.churchId from ${directoryTables.assignments} s join churches c on c.id=s.churchId
      where s.engine='sqlite2' and c.archivedDate is null and s.churchId > ${afterChurch}
        and not exists(select 1 from ${directoryTables.routes} where kind='cold' and routeKey=s.churchId)
      order by s.churchId limit ${batchSize}`.execute(this.directory());
    return rows.map(row => row.churchId).filter(church => !reservedPilot(church));
  }

  private async invalidateEmptyScans(church: string, scans: string[]) {
    if (!scans.length) return;
    await sql`DELETE FROM ${directoryTables.routes} WHERE kind='emptyScan'
      AND routeKey IN (${sql.join(scans.map(scan => sql`${`${church}/${scan}`}`))})`.execute(this.directory());
  }

  private affectedEmptyScans(module: string, statement: string): string[] {
    const written = new Set<string>();
    for (const match of statement.matchAll(/\b(?:insert(?:\s+ignore|\s+or\s+\w+)?\s+into|replace\s+into|update|delete\s+from)\s+[\`"']?([A-Za-z0-9_]+)/gi)) written.add(match[1].toLowerCase());
    return Object.entries(emptyScanTables).filter(([, tables]) => tables.some(item => {
      const [tableModule, table] = item.split(".");
      return tableModule === module && written.has(table.toLowerCase());
    })).map(([scan]) => scan);
  }

  override async call(input: Request) {
    if (input.op === "commit" && input.tx) {
      const touched = this.touchedScans.get(input.tx);
      this.touchedScans.delete(input.tx);
      try {
        return await super.call(input);
      } finally {
        if (touched) await this.invalidateEmptyScans(touched.church, touched.scans);
      }
    }
    if (input.op === "rollback" && input.tx) this.touchedScans.delete(input.tx);
    return super.call(input);
  }

  async query<R>(church: string, module: string, q: CompiledQuery, tx?: string): Promise<QueryResult<R>> {
    const writes = /^\s*select\b/i.test(q.sql) ? [] : this.affectedEmptyScans(module, q.sql);
    if (!/^\s*select\b/i.test(q.sql)) {
      const placement = await this.placement(church);
      if ("inactive" in placement && placement.inactive) {
        // Wake before attempting a write. A failed write can safely leave extra scans enabled.
        await sql`delete from ${directoryTables.routes} where churchId=${church} and kind in ('inactive','scan')`.execute(this.directory());
        placement.inactive = false;
      }
    }
    const result = await super.query<R>(church, module, q, tx);
    if (writes.length && this.sqliteDirectory) {
      if (tx) {
        const prior = this.touchedScans.get(tx);
        this.touchedScans.set(tx, { church, scans: [...new Set([...(prior?.scans ?? []), ...writes])] });
      } else await this.invalidateEmptyScans(church, writes);
    }
    return result;
  }

  allowsRegistrationEngine(engine: string) {
    return engine === "sqlite2" || (!this.sqliteDirectory && engine === "mysql");
  }

  async provision(church: string, owned = true) {
    if (!owned || !/^[A-Za-z0-9_-]{11}$/.test(church) || isIronwood(church) || reservedPilot(church)) {
      throw Error("Invalid production church provisioning request");
    }
    await this.call({ op: "create", church });
  }

  async runOwned<T>(church: string, fn: () => Promise<T>) {
    if (isIronwood(church) || reservedPilot(church)) throw Error("Internal church");
    return super.runOwned(church, fn);
  }
}

class IronwoodStore extends ChurchStore {
  async placement(church: string) {
    if (!isIronwood(church)) return { church, sqlite: false, owned: false };
    if (church !== ironwoodId) throw Error("Noncanonical Ironwood ID");
    const current = this.current();
    if (current?.church === church) return current;
    const { rows } = await sql<{ engine: string }>`select engine from ${directoryTables.assignments} where churchId=${ironwoodId}`.execute(this.directory());
    if (!rows.length) return { church, sqlite: false, owned: false };
    if (rows.length !== 1 || rows[0].engine !== "sqlite2") {
      throw Object.assign(Error("Ironwood Church storage is temporarily paused"), { statusCode: 503 });
    }
    return { church, sqlite: true, owned: true };
  }

  async sqliteChurches(_ownedOnly = false, includeArchived = false) {
    const { rows } = await sql<{ churchId: string }>`select s.churchId from ${directoryTables.assignments} s join churches c on c.id=s.churchId
      where s.churchId=${ironwoodId} and s.engine='sqlite2' ${includeArchived ? sql`` : sql`and c.archivedDate is null`}`.execute(this.directory());
    return rows.map(r => r.churchId);
  }

  async provision(): Promise<never> {
    throw Error("Use the isolated transfer for Ironwood");
  }
}

// Check the verified user after normal credential and MFA validation. An
// operator can belong to both MySQL and SQLite churches in the same login.
export async function withIronwoodLogin<T>(user: string, action: () => Promise<T>) {
  if (!user || !ironwoodRuntime() || productionChurchStorageEnabled()) return action();
  const { rows } = await sql`select 1 from ${directoryTables.assignments} s where s.churchId=${ironwoodId}
    and (exists(select 1 from userChurches u where u.churchId=s.churchId and u.userId=${user})
      or exists(select 1 from ${directoryTables.routes} r where r.kind='roleUser' and r.churchId=s.churchId and r.entityId=${user}))`.execute(pool("membership"));
  return rows.length ? discoverIronwood(action) : action();
}


class ProductionPilot extends ChurchStore {
  override get sqliteDirectory() {
    return productionDirectorySqliteEnabled();
  }

  async placement(church: string) {
    if (reservedPilot(church) && church !== pilotChurch) throw Error("Noncanonical pilot ID");
    const sqlite = church === pilotChurch;
    return { church, sqlite, owned: sqlite };
  }

  async sqliteChurches() {
    return [pilotChurch];
  }

  async provision(): Promise<never> {
    throw Error("Production pilot cannot provision churches");
  }
}

// A local Playwright bootstrap injects the worker before creating the API. No
// environment switch can activate a local transport in a deployed Lambda.
export function registerLocalWorker(transport: (request: Request) => Promise<Reply>, options?: SqliteDirectoryOptions & { layout: unknown[] }) {
  if ((!localDirectory() && process.env.ENVIRONMENT !== "dev") || process.env.AWS_LAMBDA_FUNCTION_NAME || local || store) throw new Error("Local worker requires a fresh dev process");
  if (options && (options.sqliteDirectory !== true || !Array.isArray(options.layout) || !options.layout.length)) {
    throw new Error("Local SQLite directory requires a stored tenant layout");
  }
  local = new ChurchStore((module) => pool(module), transport, options);
}
export function demoStore() {
  if (demoDirectorySqliteEnabled()) {
    return (sqliteDirectoryStore ??= new ChurchStore((module) => pool(module), invoke, {
      sqliteDirectory: true,
      async layout() {
        const { rows } = await sql<{ body: string }>`SELECT body FROM directoryLayouts WHERE version=1`.execute(pool("membership"));
        const layout = rows.length === 1 && JSON.parse(rows[0].body);
        if (!Array.isArray(layout) || !layout.length) throw new Error("Missing demo tenant layout");
        return demoTenantLayout(layout);
      }
    }));
  }
  if (inPilot()) return (pilot ??= new ProductionPilot((module) => pool(module), (input) => invoke(input, "pilot")));
  if (productionChurchStorageEnabled()) {
    return (production ??= new ProductionChurchStore((module) => pool(module), (input) =>
      isIronwood(input.church) ? discoverIronwood(() => invoke(input, "ironwood")) : invoke(input, "production")));
  }
  if (inIronwoodScope()) return (ironwood ??= new IronwoodStore((module) => pool(module), (input) => invoke(input, "ironwood")));
  if (local && (localDirectory() || process.env.ENVIRONMENT === "dev") && !process.env.AWS_LAMBDA_FUNCTION_NAME) return local;
  if (!demoStorageEnabled()) return undefined;
  return (store ??= new ChurchStore((module) => pool(module)));
}
export function registrationStore() {
  return inIronwoodScope() && !productionChurchStorageEnabled() ? undefined : demoStore();
}
let pool: (module: string) => Db;
export function registerDemoPool(getDatabase: (module: string) => Db) {
  pool = getDatabase;
}
export function withDemoChurch<T>(church: string, action: () => Promise<T>) {
  if (isIronwood(church) && ironwoodRuntime() && !inIronwoodScope() && !productionChurchStorageEnabled()) {
    return discoverIronwood(() => demoStore().run(church, action));
  }
  const store = demoStore();
  if (reservedPilot(church) && !inPilot()) throw Error("Internal church");
  return store && church ? store.run(church, action) : action();
}

// For read-only queries that have no church ID (global reference checks,
// email feedback). Fail the entire lookup if a file cannot be verified.
export async function readAcrossChurches<T>(read: () => Promise<T>, includeArchived = false, scan?: string): Promise<T[]> {
  if (ironwoodRuntime() && !inIronwoodScope() && !productionChurchStorageEnabled()) return discoverIronwood(() => readAcrossChurches(read, includeArchived, scan));
  const store = demoStore();
  if (!store) return [await read()];
  const results = store.sqliteDirectory ? [] : [await store.run("0", read)];
  const churches = await store.sqliteChurches(false, includeArchived, scan);
  for (let i = 0; i < churches.length; i += 3) {
    results.push(...await Promise.all(churches.slice(i, i + 3).map(id => store.run(id, async () => {
      if (!store.current()?.sqlite) throw new Error("Assignment changed during church lookup");
      return read();
    }))));
  }
  return results;
}
