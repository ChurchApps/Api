// Run inside a network-isolated integration test with a synthetic localhost seed.
// Read-only MySQL import. Each invocation gets private files and a fresh signing key.
import "reflect-metadata";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { Kysely, MysqlDialect, sql as query } from "kysely";
import mysql from "mysql2/promise";
import { copy, schemas, sourceConfig } from "./copy.mjs";
import { upgrade } from "./schema.mjs";
import { getLayout } from "../church-store/layout.ts";
import { exportSqlite, databaseConfig } from "../church-store/transfer.mjs";
import { indexOwnedRoutes } from "../../deploy/church-store/registry.mjs";
import lifecycle from "../../deploy/church-store/lifecycle.cjs";
import { directory } from "../../deploy/demo-directory/service.mjs";
import { Environment } from "../../src/shared/helpers/Environment.ts";
import { KyselyPool } from "../../src/shared/infrastructure/KyselyPool.ts";
import { modules, registerLocalWorker, demoStore } from "../../src/shared/infrastructure/demo/ChurchStore.ts";
import { DemoDialect } from "../../src/shared/infrastructure/demo/DemoDialect.ts";
import {
  createDemoDirectoryPool,
  withDemoDirectoryLanguage,
  demoDirectoryLanguage,
} from "../../src/shared/infrastructure/demo/DemoDirectoryPool.ts";

const port = Number(process.argv[2]);
assert(Number.isSafeInteger(port) && port >= 1024 && port <= 65535);
assert(process.env.ENVIRONMENT === "dev" && !process.env.AWS_LAMBDA_FUNCTION_NAME);
for (const name of schemas) sourceConfig(name, false);
process.umask(0o077);
const dir = mkdtempSync(join(tmpdir(), "browser-directory-"));
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
const file = join(dir, "shared.sqlite");
const db = new DatabaseSync(file);
db.exec("BEGIN");
await copy(db, false, () => {}, []);
db.exec("PRAGMA user_version=1; COMMIT");
upgrade(db);
const layout = await getLayout();
const { endpoint, schemas: source } = databaseConfig();
const sql = await mysql.createConnection({
  ...endpoint,
  charset: "utf8mb4",
  timezone: "Z",
  dateStrings: true,
  jsonStrings: true,
  supportBigNumbers: true,
  bigNumberStrings: true,
});
try {
  await sql.query("SET time_zone='+00:00'");
  await sql.query("START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY");
  const churches = db.prepare("select id from churches where archivedDate is null").all();
  assert(churches.length <= 12 && churches.some((c) => c.id === "CHU00000001"), "Use a fresh demo seed");
  db.exec("BEGIN; UPDATE demoStorageSettings SET newChurchEngine='sqlite2' WHERE id=1");
  for (const { id } of churches) {
    assert.match(id, /^[A-Za-z0-9_-]{11}$/);
    const path = join(dir, id + ".sqlite");
    await exportSqlite(path, sql, source, id, layout);
    const tenant = new DatabaseSync(path, { readOnly: true });
    try {
      db.prepare("insert into demoChurchStorage(churchId,engine) values (?,'sqlite2')").run(id);
      await indexOwnedRoutes(
        {
          async execute(statement, params) {
            const stmt = db.prepare(statement);
            return [/^SELECT/i.test(statement) ? stmt.all(...params) : stmt.run(...params)];
          },
        },
        id,
        tenant,
      );
      for (const [kind, module, table] of [
        ["form", "membership", "forms"],
        ["file", "content", "files"],
        ["planType", "doing", "planTypes"],
        ["conversation", "messaging", "conversations"],
      ]) {
        const physical = lifecycle.physical(module, table, lifecycle.physicalVersion(tenant));
        const insert = db.prepare("insert into demoPublicOwners(kind,resourceId,churchId) values (?,?,?)");
        for (const row of tenant.prepare('select id from "' + physical + '"').iterate()) insert.run(kind, row.id, id);
      }
    } finally {
      tenant.close();
    }
  }
  db.exec("COMMIT");
} finally {
  sql.destroy();
  db.close();
}
for (const key of Object.keys(process.env))
  if (key.endsWith("_CONNECTION_STRING") || key.startsWith("AWS_")) delete process.env[key];
process.env.STORE_DIR = dir;
Environment.currentEnvironment = "dev";
Environment.jwtSecret = randomBytes(32).toString("hex");
(await import("@churchapps/apihelper")).EnvironmentBase.jwtSecret = Environment.jwtSecret;
Environment.jwtExpiration = "1h";
Environment.mauticUrl = "";
const { execute } = await import("../../deploy/church-store/store.cjs");
registerLocalWorker(async (input) => execute(input), { sqliteDirectory: true, layout });
const svc = directory(file, { log: console.warn });
const scope = new Map(
  schemas.map((m) => {
    const pool = createDemoDirectoryPool((input) => svc.execute(input), m, demoDirectoryLanguage);
    return [
      m,
      new Kysely({
        dialect: modules.includes(m) ? new DemoDialect({ pool }, demoStore(), m) : new MysqlDialect({ pool }),
      }),
    ];
  }),
);
// Local scopes bypass Environment.init. Check each real pool before reporting
// module availability to the frontend's preflight.
for (const client of scope.values()) {
  const check = await query`select 1 as ok`.execute(client);
  assert.equal(check.rows[0].ok, 1);
}
Environment.getConnectionStatus = () => ({
  loaded: [...scope.keys()],
  missing: schemas.filter((module) => !scope.has(module)),
  total: schemas.length,
});
const { createApp } = await import("../../src/app.ts");
const app = await KyselyPool.withDatabases(scope, createApp);
const server = createServer((req, res) =>
  withDemoDirectoryLanguage(req.headers["accept-language"], () => KyselyPool.withDatabases(scope, () => app(req, res))),
);
server.listen(port, "127.0.0.1", () => console.log("Local SQLite fixture ready", port));
for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => process.exit(0));
