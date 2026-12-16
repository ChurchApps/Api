import { AsyncLocalStorage } from "node:async_hooks";
import { createHmac, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import type { MysqlDialectConfig } from "kysely";
import { demoDirectorySqliteEnabled } from "./ChurchStore.js";
import { productionDirectorySqliteEnabled } from "./productionChurchStorage.js";

export type DirectoryRequest = { module: string } & (
  { op: "query"; session?: string; sql: string; args: unknown[]; locale?: string }
  | { op: "begin" | "commit" | "rollback"; session: string }
);

type Row = Record<string, unknown>;
type Result = Row[] | { affectedRows: number; changedRows: number; insertId: number };
type Callback = (error: unknown, result: Result) => void;
export type DirectoryReply =
  | { ok: true; rows?: Row[]; fields?: { name: string; type: string | null }[]; changes?: number; lastInsertRowid?: number | string }
  | { ok: false; code: string };
export type DirectoryTransport = (input: DirectoryRequest) => DirectoryReply | Promise<DirectoryReply>;
type Pool = Exclude<MysqlDialectConfig["pool"], Function>;

type RelayResult = { FunctionError?: string; Payload?: Uint8Array };
type RelayClient = { send(command: unknown, options: { abortSignal: AbortSignal }): Promise<RelayResult> };
type RelaySdk = {
  LambdaClient: new (options: { region: string; maxAttempts: number }) => RelayClient;
  InvokeCommand: new (input: { FunctionName: string; Payload: Uint8Array }) => unknown;
};
let client: RelayClient;
const directoryLanguage = new AsyncLocalStorage<string>();

export function withDemoDirectoryLanguage<T>(header: string | undefined, action: () => T): T {
  return directoryLanguage.run(header?.slice(0, 512).split(",", 16).join(","), action);
}

export function demoDirectoryLanguage() {
  return directoryLanguage.getStore();
}

async function invoke(input: DirectoryRequest): Promise<DirectoryReply> {
  const production = productionDirectorySqliteEnabled();
  const relay = production ? "api-Prod-directory" : demoDirectorySqliteEnabled() ? "api-demo-directory" : undefined;
  if (!relay) throw new Error("SQLite directory is disabled");
  let payload = JSON.stringify(input);
  if (production) {
    const secret = process.env.JWT_SECRET;
    if (!secret) throw new Error("Missing signing secret for the production directory");
    const key = createHmac("sha256", secret).update("api-Prod-directory/v1").digest("hex");
    const body = JSON.stringify({ input, until: Date.now() + 25000 });
    payload = JSON.stringify({ body, mac: createHmac("sha256", key).update(body).digest("hex") });
  }
  const sdk = createRequire(import.meta.url)("@aws-sdk/client-lambda") as RelaySdk;
  client ??= new sdk.LambdaClient({ region: "us-east-2", maxAttempts: 1 });
  const reply = await client.send(new sdk.InvokeCommand({
    FunctionName: relay,
    Payload: Buffer.from(payload)
  }), { abortSignal: AbortSignal.timeout(12000) });
  if (reply.FunctionError || !reply.Payload) throw new Error("Demo SQLite directory relay unavailable");
  return JSON.parse(Buffer.from(reply.Payload).toString("utf8")) as DirectoryReply;
}

function bind(value: unknown) {
  if (value instanceof Date) return value.toISOString().slice(0, 19).replace("T", " ");
  if (value instanceof Uint8Array) return Buffer.from(value).toJSON();
  if (typeof value === "boolean") return Number(value);
  if (typeof value === "bigint") return value.toString();
  if (value && typeof value === "object") return JSON.stringify(value);
  return value ?? null;
}

function isWireBuffer(value: unknown): value is { type: "Buffer"; data: number[] } {
  return value != null && typeof value === "object" && "type" in value && value.type === "Buffer"
    && "data" in value && Array.isArray(value.data);
}

function restoreRow(row: Row, types: ReadonlyMap<string, string>) {
  return Object.fromEntries(Object.entries(row).map(([name, value]) => {
    if (isWireBuffer(value)) return [name, Buffer.from(value.data)];
    if (value == null) return [name, value];
    const type = types.get(name);
    if (type === "BIT") return [name, Boolean(value)];
    if ((type === "JSON_TEXT" || type === "JSON") && typeof value === "string") return [name, JSON.parse(value)];
    if (["DATE", "DATETIME", "TIMESTAMP"].includes(type) && typeof value === "string") {
      const iso = value.length === 10 ? value + "T00:00:00Z" : value.replace(" ", "T");
      return [name, new Date(/(?:Z|[+-]\d{2}:?\d{2})$/i.test(iso) ? iso : iso + "Z")];
    }
    return [name, value];
  }));
}

class DirectoryConnection {
  private session?: string;
  private closed = false;

  constructor(
    private readonly transport: DirectoryTransport,
    private readonly module: string,
    private readonly locale?: () => string
  ) {}

  private async call(input: DirectoryRequest) {
    const reply = await this.transport(input);
    if (!reply) throw new Error("Invalid demo SQLite directory reply");
    if (reply.ok === false) throw Object.assign(new Error("Demo SQLite directory error"), { code: reply.code });
    if (reply.ok !== true) throw new Error("Invalid demo SQLite directory reply");
    return reply;
  }

  private async finish(op: "commit" | "rollback") {
    if (!this.session) throw new Error("No demo directory transaction");
    await this.call({ op, module: this.module, session: this.session });
    this.session = undefined;
  }

  private async execute(sql: string, args: unknown[]): Promise<Result> {
    if (this.closed) throw new Error("Demo directory connection is closed");
    const command = sql.trim().replace(/;$/, "").trimEnd().replace(/\s+/g, " ").toLowerCase();
    if (/^set transaction\b/.test(command)) {
      // SQLite serializes directory writers. It can provide stronger isolation than weaker MySQL levels.
      if (this.session || !/^set transaction (?:read write|isolation level (?:serializable|repeatable read|read committed|read uncommitted)(?:, read write)?)$/.test(command)) {
        throw new Error("Unsupported demo directory transaction settings");
      }
      return [];
    }
    if (/^(?:begin(?: immediate| transaction)?|start transaction)$/.test(command)) {
      if (this.session) throw new Error("Demo directory transaction already started");
      this.session = randomUUID();
      await this.call({ op: "begin", module: this.module, session: this.session });
      return [];
    }
    if (command === "commit" || command === "rollback") {
      await this.finish(command);
      return [];
    }

    const reply = await this.call({
      op: "query",
      module: this.module,
      sql,
      args: args.map(bind),
      ...(this.session && { session: this.session }),
      ...(this.locale && { locale: this.locale() })
    });
    if (reply.rows) {
      const types = new Map((reply.fields ?? []).map(({ name, type }) => [name, type?.toUpperCase()]));
      return reply.rows.map((row) => restoreRow(row, types));
    }
    if (typeof reply.changes !== "number") throw new Error("Invalid demo SQLite directory query reply");
    return { affectedRows: reply.changes, changedRows: reply.changes, insertId: Number(reply.lastInsertRowid ?? 0) };
  }

  query(sql: string, args: unknown[]): { stream<T>(): AsyncIterableIterator<T> };
  query(sql: string, args: unknown[], done: Callback): void;
  query(sql: string, args: unknown[], done?: Callback) {
    if (done) {
      this.execute(sql, args).then((result) => done(null, result), (error) => done(error, undefined));
      return;
    }
    const execute = () => this.execute(sql, args);
    return {
      async *stream<T>() {
        const result = await execute();
        if (Array.isArray(result)) for (const row of result) yield row as T;
      }
    };
  }

  async release() {
    if (this.closed) return;
    this.closed = true;
    if (this.session) {
      // A lost response can leave a server-side transaction. Attempt rollback before giving up to its lease expiry.
      await this.finish("rollback").catch((): void => {});
    }
  }
}

export function createDemoDirectoryPool(transport: DirectoryTransport = invoke, module = "membership", locale?: () => string): Pool {
  const leases = new Set<DirectoryConnection>();
  const releases = new Set<Promise<void>>();
  let closed = false;
  function release(connection: DirectoryConnection) {
    leases.delete(connection);
    const cleanup = connection.release();
    releases.add(cleanup);
    void cleanup.finally(() => releases.delete(cleanup));
  }
  return {
    getConnection(callback) {
      if (closed) return callback(new Error("Demo directory pool is closed"), undefined);
      const connection = new DirectoryConnection(transport, module, locale);
      leases.add(connection);
      callback(null, { query: connection.query.bind(connection), release: () => release(connection) });
    },
    end(callback) {
      closed = true;
      for (const connection of leases) release(connection);
      void Promise.all(releases).then(() => callback(null), callback);
    }
  };
}
