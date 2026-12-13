import { spawn, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync, mkdirSync, readdirSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createPool, type PoolOptions } from "mysql2";
import { Kysely, MysqlDialect, sql } from "kysely";
import type { Store } from "./store.js";

// No connection strings, no shared socket, no use of Environment.init or project config.
export async function startMysql(dir: string) {
  const home = join(dir, "private-mysql");
  mkdirSync(home, { mode: 0o700 });
  const socketPath = join(home, "mysql.sock");
  const args = [
    "--no-defaults",
    "--datadir=" + join(home, "data"),
    "--skip-networking",
    "--mysqlx=OFF",
    "--socket=" + socketPath,
    "--pid-file=" + join(home, "server.pid"),
    "--skip-log-bin",
    "--tmpdir=" + home,
    "--default-time-zone=+00:00",
  ];
  const options = { cwd: home, env: { PATH: process.env.PATH, HOME: home, TZ: "UTC" } };
  const version = execFileSync("mysqld", ["--no-defaults", "--version"], options).toString();
  if (!/Ver 8\./.test(version)) throw new Error("Private test requires MySQL 8");
  execFileSync("mysqld", [...args, "--initialize-insecure"], { ...options, timeout: 120000 });
  const server = spawn("mysqld", args, { ...options, stdio: ["ignore", "ignore", "inherit"] });
  const exited = new Promise<void>((resolve) => server.once("close", () => resolve()));
  return runOnServer(
    { socketPath, user: "root", password: "" },
    async () => {
      server.kill("SIGTERM");
      await exited;
      rmSync(home, { recursive: true });
    },
    async (admin) => {
      let ready = false;
      for (let i = 0; i < 150; i++) {
        if (server.exitCode !== null || server.signalCode) break;
        if (existsSync(socketPath)) {
          try {
            await sql`SELECT 1`.execute(admin.db);
            ready = true;
            break;
          } catch {
            /* the private socket may exist before startup finishes */
          }
        }
        await delay(200);
      }
      if (!ready) throw new Error("Private MySQL startup failed");
    },
  );
}

export function localOptions() {
  const localEnv = new URL("../../.env", import.meta.url);
  if (!existsSync(localEnv)) throw new Error("Missing Api/.env with local Attendance connection setting");
  const env = readFileSync(localEnv, "utf8");
  const value = env.match(/^ATTENDANCE_CONNECTION_STRING=(.*)$/m)?.[1].trim();
  if (!value) throw new Error("Missing ATTENDANCE_CONNECTION_STRING in sibling Api/.env");
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("Invalid local Attendance connection string");
  }
  if (
    url.protocol !== "mysql:" ||
    !["localhost", "127.0.0.1"].includes(url.hostname) ||
    (url.port && url.port !== "3306") ||
    url.pathname !== "/attendance"
  ) {
    throw new Error("Expected local MySQL on port 3306 with the attendance database");
  }
  return {
    host: "127.0.0.1",
    port: 3306,
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
  };
}

export async function startLocalhost() {
  return runOnServer(localOptions());
}

async function runOnServer(
  options: PoolOptions,
  shutdown?: () => Promise<void>,
  wait?: (admin: Store) => Promise<void>,
) {
  const stores: Store[] = [];
  function connect(database?: string): Store {
    const pool = createPool({
      ...options,
      database,
      timezone: "Z",
      charset: "utf8mb4",
      connectionLimit: 2,
      connectTimeout: 2000,
      typeCast(field, next) {
        if (field.type === "BIT" && field.length === 1) {
          const bit = field.buffer();
          return bit === null ? null : bit[0] === 1;
        }
        return next();
      },
    });
    const store: Store = { engine: "mysql", db: new Kysely({ dialect: new MysqlDialect({ pool }) }) };
    stores.push(store);
    return store;
  }
  const admin = connect();
  const prefix = "sqlite_lab_" + randomBytes(8).toString("hex");
  const created: string[] = [];
  async function stop() {
    try {
      if (!shutdown) {
        for (const name of created) {
          await sql`DROP DATABASE ${sql.id(name)}`.execute(admin.db);
        }
      }
    } finally {
      try {
        await Promise.all(stores.map((s) => s.db.destroy()));
      } finally {
        await shutdown?.();
      }
    }
  }
  try {
    await wait?.(admin);
    const migrations = new URL("../migrations/attendance/", import.meta.url);
    async function init(kind: "source" | "restore") {
      const name = prefix + "_" + kind;
      await sql`CREATE DATABASE ${sql.id(name)} CHARACTER SET utf8mb4`.execute(admin.db);
      created.push(name);
      console.log("Created temporary schema", name);
      const store = connect(name);
      for (const file of readdirSync(migrations)
        .filter((f) => f.endsWith(".ts"))
        .sort()) {
        await (await import(new URL(file, migrations).href)).up(store.db);
      }
      return store;
    }
    return { source: await init("source"), target: await init("restore"), stop };
  } catch (error) {
    await stop();
    throw error;
  }
}
