import { readFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { Kysely, SqliteDialect } from "kysely";
import "reflect-metadata";
import { ServiceRepo } from "../../src/modules/attendance/repositories/ServiceRepo.js";
import type { AttendanceDatabase } from "../../src/modules/attendance/db/DatabaseTypes.js";
import { withAttendanceDb } from "../../src/modules/attendance/db/context.js";

import { fixture } from "./workload.js";

const CHURCH_ID = "LAB00000001";
const SERVICE_ID = "LABSRV00001";
const DEFAULT_DB_PATH = "/var/lib/churchlab/church.sqlite";
const DB_PATH = process.env.SQLITE_DB_PATH || DEFAULT_DB_PATH;
const HOST = process.env.HOST || "0.0.0.0";
const PORT = Number(process.env.PORT || 8080);
const BOOT_ID = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
const MAX_BODY_BYTES = 8192;

if (!Number.isInteger(PORT) || PORT < 0 || PORT > 65535) throw new Error("Invalid PORT");
if (!BOOT_ID) throw new Error("Missing Linux boot ID");

mkdirSync(dirname(DB_PATH), { recursive: true, mode: 0o750 });
const sqlite = new DatabaseSync(DB_PATH);
sqlite.exec(`
  PRAGMA journal_mode=WAL;
  PRAGMA synchronous=FULL;
  PRAGMA busy_timeout=5000;
  CREATE TABLE IF NOT EXISTS services (
    id TEXT PRIMARY KEY NOT NULL,
    churchId TEXT NOT NULL,
    campusId TEXT,
    name TEXT NOT NULL,
    removed INTEGER NOT NULL DEFAULT 0 CHECK (removed IN (0, 1))
  );
  CREATE INDEX IF NOT EXISTS idx_services_church_removed_name
    ON services(churchId, removed, name);
`);

function bind(value: unknown): SQLInputValue {
  if (typeof value === "boolean") return value ? 1 : 0;
  if (value instanceof Date) return value.toISOString().slice(0, 19).replace("T", " ");
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "bigint" ||
    value instanceof Uint8Array
  ) {
    return value;
  }
  throw new TypeError("Unsupported SQLite parameter");
}

const dialect = new SqliteDialect({
  database: {
    close() {
      sqlite.close();
    },
    prepare(query) {
      const statement = sqlite.prepare(query);
      return {
        reader: statement.columns().length > 0,
        all: (parameters) => statement.all(...parameters.map(bind)),
        run: (parameters) => statement.run(...parameters.map(bind)),
        *iterate(parameters) {
          for (const row of statement.iterate(...parameters.map(bind))) yield row;
        },
      };
    },
  },
});
const db = new Kysely<AttendanceDatabase>({ dialect });
const services = new ServiceRepo();
let writes = Promise.resolve();

function serializeWrite<T>(action: () => Promise<T>): Promise<T> {
  const result = writes.then(action, action);
  writes = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

function send(res: ServerResponse, status: number, payload: unknown) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    "x-lab-boot": BOOT_ID,
  });
  res.end(body);
}

function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error("Body too large"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(Object.assign(new Error("Malformed JSON"), { status: 400 }));
      }
    });
    req.on("error", reject);
  });
}

const benchmark = fixture(sqlite);

async function handle(req: IncomingMessage, res: ServerResponse) {
  if (req.headers["x-lab-church-id"] !== CHURCH_ID) {
    send(res, 403, { error: "Forbidden" });
    return;
  }
  if (req.method === "GET" && req.url?.startsWith("/bench/")) {
    const [, , name, step] = req.url.split("/");
    const data = benchmark(name, step);
    send(res, data ? 200 : 404, data || {});
    return;
  }
  if (req.url !== "/attendance/services") {
    send(res, 404, { error: "Not found" });
    return;
  }

  if (req.method === "GET") {
    const result = await withAttendanceDb({ db, engine: "sqlite" }, async () => {
      const rows = await services.loadAll(CHURCH_ID);
      return services.convertAllToModel(CHURCH_ID, rows);
    });
    send(res, 200, { churchId: CHURCH_ID, engine: "sqlite", services: result });
    return;
  }

  if (req.method !== "PUT") {
    send(res, 404, { error: "Not found" });
    return;
  }

  if (!req.headers["content-type"]?.toLowerCase().startsWith("application/json")) {
    send(res, 415, { error: "Expected application/json" });
    return;
  }

  let body: unknown;
  try {
    body = await readBody(req);
  } catch (error) {
    const status = (error as { status?: number }).status || 400;
    send(res, status, { error: status === 413 ? "Body too large" : "Malformed JSON" });
    return;
  }
  if (
    !body ||
    typeof body !== "object" ||
    Array.isArray(body) ||
    Object.keys(body).length !== 1 ||
    typeof (body as { name?: unknown }).name !== "string"
  ) {
    send(res, 400, { error: "Expected {name: string}" });
    return;
  }
  const name = (body as { name: string }).name.trim();
  if (!name || name.length > 80) {
    send(res, 400, { error: "Name must contain 1 to 80 characters" });
    return;
  }

  const result = await serializeWrite(() =>
    withAttendanceDb({ db, engine: "sqlite" }, async () => {
      const current = await services.load(CHURCH_ID, SERVICE_ID);
      const saved = await services.save({
        id: current?.id,
        churchId: CHURCH_ID,
        campusId: null,
        name,
      });
      if (saved.id !== SERVICE_ID) throw new Error("Unexpected deterministic service ID");
      return { created: current === null, service: services.convertToModel(CHURCH_ID, saved) };
    }),
  );
  send(res, result.created ? 201 : 200, {
    churchId: CHURCH_ID,
    engine: "sqlite",
    services: [result.service],
  });
}

const server = createServer((req, res) => {
  void handle(req, res).catch(() => {
    if (!res.headersSent) send(res, 500, { error: "Internal server error" });
    else res.destroy();
  });
});

server.listen(PORT, HOST, () => {
  const address = server.address();
  if (address && typeof address !== "string") console.log(`LISTENING ${address.port}`);
});

async function stop() {
  server.close(() => void db.destroy());
}
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
