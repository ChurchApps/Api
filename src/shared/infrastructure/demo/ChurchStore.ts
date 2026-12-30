import { isChurchAccess, withoutChurchAccess } from "./churchAccess.js";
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
import { relayClient } from "./relayClient.js";
import { anyInBatches } from "./anyInBatches.js";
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

type Db = Kysely<unknown>;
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
export type Request = { interactive?: true; token?: string; digest?: string; op: string; church: string; tx?: string; layout?: unknown[]; module?: string; sql?: string; args?: unknown[] };
interface SqliteDirectoryOptions {
  sqliteDirectory: true;
  layout: unknown[] | (() => Promise<unknown[]>);
}
const send = relayClient("church");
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
  const result = await send(relay, payload);
  if (result.FunctionError || !result.Payload) throw new Error("Demo church storage unavailable");
  return JSON.parse(Buffer.from(result.Payload).toString("utf8"));
}

class MissingChurchAssignment extends Error {
  constructor(readonly church: string) {
    super("Missing SQLite storage assignment for church " + church);
  }
}

// A missing assignment alone is an operational failure. Confirm absence only
// after a public lookup fails for the exact church named by the route.
export async function missingPublicChurch(error: unknown, church: unknown) {
  if (!(error instanceof MissingChurchAssignment) || typeof church !== "string" || church !== error.church) return false;
  const store = demoStore();
  if (!store?.sqliteDirectory) return false;
  const { rows } = await sql<{ found: number }>`select exists(select 1 from churches where id COLLATE NOCASE=${church.trim()}) as found`
    .execute(store.directory());
  return rows.length === 1 && rows[0].found === 0;
}

// loadPairs already requires the exact directory route before publishing a
// host. Restrict candidate churches before opening any files, while retaining
// the per-domain ownership check, inactive hints and canonical assignments.
function scanCandidates(scan?: string) {
  // ChurchEmailLimiter lets only approved churches send the mail SES feedback is matched to. Opening
  // every church file for each bounce outlasts the Lambda.
  if (scan === "feedback") return sql`and c.emailApprovedDate is not null`;
  if (scan !== "domainPairs" && scan !== "domainSites") return sql``;
  // Only a church with a site address can send a domain anywhere but its own address.
  return sql`and s.churchId in (select churchId from ${directoryTables.routes} where kind='domain')
    ${scan === "domainSites" ? sql`and s.churchId in (select churchId from ${directoryTables.routes} where kind='site')` : sql``}`;
}
const domainScan = (scan?: string) => scan === "domainPairs" || scan === "domainSites";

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
    const directory = { church, sqlite: false, owned: false };
    if (!church || church === "0") return directory;
    const collation = this.sqliteDirectory ? sql`NOCASE` : sql`ascii_general_ci`;
    const cold = this.sqliteDirectory ? sql`, exists(select 1 from ${directoryTables.routes} r where r.kind='cold' and r.routeKey=${directoryTables.assignments}.churchId) as cold` : sql``;
    const { rows } = await sql<{ churchId: string; engine: string; cold?: number }>`select churchId, engine ${cold} from ${directoryTables.assignments} where churchId COLLATE ${collation}=${church}`.execute(
      this.database("membership")
    );
    if (!rows.length) {
      if (this.sqliteDirectory) throw new MissingChurchAssignment(church);
      return directory;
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
    return engine === "sqlite2";
  }

  async ownedChurches(includeArchived = false) {
    return this.sqliteChurches(true, includeArchived);
  }

  async sqliteChurches(ownedOnly = false, includeArchived = false, scan?: string) {
    const { rows } = await sql<{churchId: string}>`select s.churchId from ${directoryTables.assignments} s join churches c on c.id=s.churchId
      where s.engine in ('sqlite','sqlite2') ${scanCandidates(scan)} ${ownedOnly || this.sqliteDirectory ? sql`and s.engine='sqlite2'` : sql``}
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

  async call(input: Request) {
    const reply = await this.transport(input);
    if (!reply.ok || reply.church !== input.church) {
      throw Object.assign(new Error("Demo church storage error: " + input.op), { code: reply.code || "SQLITE_ERROR" });
    }
    return reply;
  }

  async provision(church: string, owned = true) {
    if (!/^[A-Za-z0-9_-]{11}$/.test(church)) throw new Error("Invalid demo church ID");
    if (!owned) throw new Error("SQLite directory requires owned church storage");
    const storedLayout = this.directoryOptions?.layout;
    const layout = typeof storedLayout === "function" ? await storedLayout()
      : storedLayout;
    if (!layout?.length) throw new Error("Missing SQLite church layout");
    await this.call({ op: "create", church, layout });
  }

  async query<R>(church: string, module: string, q: CompiledQuery, tx?: string): Promise<QueryResult<R>> {
    const args = q.parameters.map((value) => {
      // DateHelper uses the API process's local calendar, including
      // all-day events. Lambda is UTC. A local developer may be in another zone.
      if (value instanceof Date) return new Date(value.getTime() - value.getTimezoneOffset() * 60000).toISOString().slice(0, 19).replace("T", " ");
      if (typeof value === "boolean") return Number(value);
      if (typeof value === "bigint") return String(value);
      if (typeof value === "object" && value !== null) return JSON.stringify(value);
      return value ?? null;
    });
    const statement = sqliteSql(q.sql);
    const reply = await this.call({ op: "query", church, module, sql: statement, args, tx, ...(isChurchAccess() && { interactive: true }) });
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
      if (scan === "scheduledNotifications") {
        return !(await sql`SELECT 1 FROM scheduledNotifications WHERE status IN ('pending','processing','preparing','queued','sending') LIMIT 1`.execute(this.database("messaging"))).rows.length;
      }
      if (scan === "screenReadiness") {
        return !(await sql`SELECT 1 FROM settings WHERE keyName='freeplayReadinessEmail' LIMIT 1`.execute(this.database("membership"))).rows.length;
      }
      // Mirrors NotificationRepo.loadPendingEscalation and loadUndelivered.
      if (scan === "escalateDelivery") {
        return !(await sql`SELECT 1 FROM notifications WHERE isNew=1 AND deliveryMethod IN ('socket','push') LIMIT 1`.execute(this.database("messaging"))).rows.length;
      }
      if (scan === "individualEmails") {
        return !(await sql`SELECT 1 FROM notifications WHERE isNew=1
          AND (deliveryMethod IS NULL OR deliveryMethod IN ('','push','socket','email')) LIMIT 1`.execute(this.database("messaging"))).rows.length;
      }
      return false;
    };
    try {
      if (!await probe()) return false;
      // Publish after a negative result and verify again to cover a racing write.
      // Spread expiries over the last quarter of the window so churches cached
      // in one pass are not all probed again in the same timer run.
      const ttl = emptyScanCacheSeconds[scan];
      const expires = Math.floor(Date.now() / 1000) + ttl - Math.floor(Math.random() * ttl / 4);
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
    const directory = { church, sqlite: false, owned: false };
    if (!church || church === "0") return directory;
    const sqliteDirectory = this.sqliteDirectory;
    const collation = sqliteDirectory ? sql`NOCASE` : sql`ascii_general_ci`;
    const { rows } = await sql<{ churchId: string; engine: string; inactive?: number; cold?: number }>`select s.churchId, s.engine,
      exists(select 1 from ${directoryTables.routes} a where a.kind='cold' and a.routeKey=s.churchId) as cold,
      exists(select 1 from ${directoryTables.routes} i where i.kind='inactive' and i.routeKey=s.churchId) as inactive
      from ${directoryTables.assignments} s where s.churchId COLLATE ${collation}=${church.trim()}`.execute(this.directory());
    if (!rows.length) {
      if (sqliteDirectory) throw new MissingChurchAssignment(church);
      return directory;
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
    if (!scan || (!domainScan(scan) && !Object.hasOwn(scanTables, scan))) {
      return (await super.sqliteChurches(true, includeArchived)).filter((church) => !reservedPilot(church));
    }
    // Existing migration receipts use "owned" for the combined webhook/domain scan.
    const hint = scan === "webhookDeliveries" || domainScan(scan) ? "owned" : scan;
    const scanKey = this.sqliteDirectory ? sql`(s.churchId || '/' || ${hint}) COLLATE BINARY`
      : sql`concat(convert(s.churchId using utf8mb4) collate utf8mb4_bin,'/',${hint})`;
    const { rows } = await sql<{ churchId: string }>`
      select s.churchId from ${directoryTables.assignments} s join churches c on c.id=s.churchId
      where s.engine='sqlite2' ${scanCandidates(scan)} ${includeArchived ? sql`` : sql`and c.archivedDate is null`}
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

  private affectedEmptyScans(module: string, statement: string, parameters: readonly unknown[]): string[] {
    const written = new Set<string>();
    for (const match of statement.matchAll(/\b(?:insert(?:\s+ignore|\s+or\s+\w+)?\s+into|replace\s+into|update|delete\s+from)\s+[\`"']?([A-Za-z0-9_]+)/gi)) written.add(match[1].toLowerCase());
    return Object.entries(emptyScanTables).filter(([scan, tables]) => tables.some(item => {
      const [tableModule, table] = item.split(".");
      return tableModule === module && written.has(table.toLowerCase());
    // Only a failed gift needs follow-up. Importing or recording gifts skips the directory call.
    }) && (scan !== "dunningEmails" || /failed/i.test(statement) || parameters.some(value => /^failed$/i.test(String(value))))).map(([scan]) => scan);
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
    const writes = /^\s*select\b/i.test(q.sql) ? [] : this.affectedEmptyScans(module, q.sql, q.parameters);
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

// Like readAcrossChurches for a yes/no question: stops opening church files
// once one church answers yes.
export async function anyAcrossChurches(read: () => Promise<unknown>, includeArchived = false, scan?: string): Promise<boolean> {
  if (ironwoodRuntime() && !inIronwoodScope() && !productionChurchStorageEnabled()) return discoverIronwood(() => anyAcrossChurches(read, includeArchived, scan));
  const store = demoStore();
  if (!store) return Boolean(await read());
  if (!store.sqliteDirectory && await store.run("0", read)) return true;
  const churches = await store.sqliteChurches(false, includeArchived, scan);
  return anyInBatches(churches, 3, id => store.run(id, async () => {
    if (!store.current()?.sqlite) throw new Error("Assignment changed during church lookup");
    return withoutChurchAccess(read);
  }));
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
      return withoutChurchAccess(read);
    }))));
  }
  return results;
}
