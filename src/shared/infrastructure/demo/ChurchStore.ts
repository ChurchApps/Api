import { sqliteSql } from "./sqliteSql.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { createRequire } from "node:module";
import { sql, type Kysely, type CompiledQuery, type QueryResult } from "kysely";

export const modules = ["membership", "attendance", "doing", "giving", "content", "messaging"];
// These repositories serve the directory, access checks or cross-church dispatchers.
// The remaining churchId tables are local to a church file.
const shared: Record<string, Set<string>> = {
  membership: new Set(
    (
      "churches users userMfa roles roleMembers rolePermissions userChurches memberPermissions " +
      "accessLogs apiKeys domains sites loginAttempts oAuthDeviceCodes oAuthCodes oAuthRelaySessions oAuthClients oAuthTokens " +
      "clientErrors jobRuns usageTrends webhookDeliveries webhooks demoChurchStorage demoPublicOwners demoStorageSettings"
    )
      .toLowerCase()
      .split(" ")
  ),
  content: new Set("songdetails songdetaillinks biblelookups bibleversetexts bibleverses biblechapters biblebooks bibletranslations".split(" ")),
  messaging: new Set(["connections", "blockedips"])
};

export function sharedTable(module: string, table: string) {
  return !modules.includes(module) || shared[module]?.has(table.toLowerCase()) || table.toLowerCase().startsWith("kysely_migration");
}

export function demoStorageEnabled() {
  return (
    process.env.STAGE === "demo" &&
    process.env.ENVIRONMENT === "demo" &&
    process.env.AWS_REGION === "us-east-2" &&
    /^api-demo-/.test(process.env.AWS_LAMBDA_FUNCTION_NAME || "")
  );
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
  id?: string;
  rows?: Record<string, unknown>[];
  changes?: number;
  types?: Record<string, string>;
}
export type Request = { op: string; church: string; tx?: string; layout?: unknown[]; module?: string; sql?: string; args?: unknown[] };
let client: Connection;
async function invoke(input: Request): Promise<Reply> {
  // Load the Node Lambda runtime's SDK only in the demo Lambda. Never replay a write on transport failure.
  const sdk = createRequire(import.meta.url)("@aws-sdk/client-lambda") as Lambda;
  client ??= new sdk.LambdaClient({ region: "us-east-2", maxAttempts: 1 });
  const result = await client.send(
    new sdk.InvokeCommand({
      FunctionName: "api-demo-church-store",
      Payload: Buffer.from(JSON.stringify(input))
    }),
    { abortSignal: AbortSignal.timeout(12000) }
  );
  if (result.FunctionError || !result.Payload) throw new Error("Demo church storage unavailable");
  return JSON.parse(Buffer.from(result.Payload).toString("utf8"));
}

export class ChurchStore {
  private readonly scope = new AsyncLocalStorage<{ church: string; sqlite: boolean }>();
  constructor(
    private readonly database: (module: string) => Db,
    private readonly transport = invoke
  ) {}

  directory(module = "membership") {
    return this.database(module);
  }

  current() {
    return this.scope.getStore();
  }

  async assigned(church: string): Promise<boolean> {
    if (!church || church === "0") return false;
    const current = this.current();
    if (current?.church === church) return current.sqlite;
    const { rows } = await sql<{ churchId: string; engine: string }>`select churchId, engine from demoChurchStorage where churchId COLLATE ascii_general_ci=${church}`.execute(
      this.database("membership")
    );
    if (!rows.length) return false;
    if (rows[0].engine !== "sqlite" || rows[0].churchId !== church) throw new Error("Unknown demo church storage assignment");
    return true;
  }

  async run<T>(church: string, fn: () => Promise<T>) {
    return this.scope.run({ church, sqlite: await this.assigned(church) }, fn);
  }

  private async schema(module: string) {
    const db = this.database(module);
    const { rows: columns } = await sql<Column>`select c.table_name as tbl, c.column_name as name, c.data_type as kind,
      c.is_nullable='NO' as required, c.column_key='PRI' as pk, c.column_default as def
      from information_schema.columns c where c.table_schema=database()
      and exists (select 1 from information_schema.columns k where k.table_schema=c.table_schema and k.table_name=c.table_name and k.column_name='churchId')
      order by c.table_name,c.ordinal_position`.execute(db);
    const { rows: indexes } = await sql<Index>`select table_name as tbl, 1-non_unique as isUnique,
      group_concat(column_name order by seq_in_index) as cols from information_schema.statistics
      where table_schema=database() and index_name!='PRIMARY' group by table_name,index_name,non_unique`.execute(db);
    const names = [...new Set(columns.map((c) => c.tbl))].filter((name) => !sharedTable(module, name));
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

  async provision(church: string) {
    if (!/^[A-Za-z0-9_-]{11}$/.test(church)) throw new Error("Invalid demo church ID");
    const layout = (await Promise.all(modules.map((m) => this.schema(m)))).flat();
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
}

let store: ChurchStore | undefined;
let local: ChurchStore | undefined;

// A local Playwright bootstrap injects the worker before creating the API. No
// environment switch can activate a local transport in a deployed Lambda.
export function registerLocalWorker(transport: (request: Request) => Promise<Reply>) {
  if (process.env.ENVIRONMENT !== "dev" || process.env.AWS_LAMBDA_FUNCTION_NAME || local || store) throw new Error("Local worker requires a fresh dev process");
  local = new ChurchStore((module) => pool(module), transport);
}
export function demoStore() {
  if (local && process.env.ENVIRONMENT === "dev" && !process.env.AWS_LAMBDA_FUNCTION_NAME) return local;
  if (!demoStorageEnabled()) return undefined;
  return (store ??= new ChurchStore((module) => pool(module)));
}
let pool: (module: string) => Db;
export function registerDemoPool(getDatabase: (module: string) => Db) {
  pool = getDatabase;
}
export function withDemoChurch<T>(church: string, action: () => Promise<T>) {
  const store = demoStore();
  return store && church ? store.run(church, action) : action();
}
