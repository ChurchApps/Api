import "reflect-metadata";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { directory } from "./service.mjs";
import { upgrade } from "../../tools/shared-trial/schema.mjs";
import { createDemoDirectoryPool } from "../../src/shared/infrastructure/demo/DemoDirectoryPool.ts";
import { exercise } from "../../tools/shared-trial/exercise.mjs";
import { setTimeout as sleep } from "node:timers/promises";
import bcrypt from "bcryptjs";
import baseline from "../../tools/shared-trial/directory-v1.json" with { type: "json" };
function open(t, ttl, seed) {
  const dir = mkdtempSync(join(tmpdir(), "gateway-test-"));
  const file = join(dir, "shared.sqlite");
  const db = new DatabaseSync(file);
  if (seed) {
    for (const statement of baseline) db.exec(statement);
    db.exec("PRAGMA user_version=1");
    seed(db);
  }
  const layout = upgrade(db);
  db.close();
  const service = directory(file, { ttl, log: console.warn });
  t.after(async () => {
    await service.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, layout, ...service };
}
test("transport enforces owner, expiry, isolation and restricted SQLite operations", async (t) => {
  const { execute } = open(t, 120);
  const session = randomUUID();
  const run = (op, extra = {}) => execute({ op, module: "membership", session, ...extra });
  const query = (sql, owner) => execute({ op: "query", module: "membership", session: owner, sql, args: [] });
  assert((await run("begin")).ok);
  assert((await query("INSERT INTO users(id,email) VALUES('x','x@example.invalid')", session)).ok);
  assert(!(await run("commit", { session: randomUUID() })).ok);
  const pending = query("SELECT COUNT(*) AS n FROM users");
  await sleep(150);
  assert.equal((await pending).rows[0].n, 0);
  assert(!(await run("commit")).ok);
  for (const bad of [
    "ATTACH ':memory:' as b",
    "DELETE FROM directoryLayouts",
    "SELECT * FROM sqlite_master",
    "SELECT 1; DELETE FROM users",
    "PRAGMA user_version=4",
    "BEGIN",
  ])
    assert.equal((await query(bad)).ok, false);
});
test("real repositories, directory transactions, files and login over serialized transport", async (t) => {
  const legacy = { id: "LEGACY00001", email: "legacy@domain-", password: "synthetic-fixture-password" };
  const { dir, layout, execute, db } = open(t, undefined, (seed) => {
    seed.prepare("INSERT INTO users(id,email,password) VALUES(?,?,?)").run(legacy.id, legacy.email, bcrypt.hashSync(legacy.password, 6));
  });
  const wire = (v) => JSON.parse(JSON.stringify(v));
  let checkingLogin = false;
  let limitQueries = 0;
  const pool = createDemoDirectoryPool(async (req) => {
    if (checkingLogin && req.op === "query" && /^select .*loginAttempts/i.test(req.sql)) limitQueries++;
    return wire(await execute(wire(req)));
  });
  await exercise(db, dir, (phase) => { checkingLogin = phase === "login"; }, layout, undefined, pool, legacy);
  // One quota check per password sign-in, irrespective of bucket count.
  assert.equal(limitQueries, 3);
});

test("site and church subdomains cannot be claimed twice through the directory service", async (t) => {
  const { execute } = open(t);
  const query = (sql, args = []) => execute({ module: "membership", op: "query", sql, args });
  assert((await query("INSERT INTO churches(id,subDomain,archivedDate) VALUES('c','example','2026-01-01')")).ok);
  assert((await query("INSERT INTO demoOwnedRoutes(kind,routeKey,churchId,entityId) VALUES('site','EXAMPLE','s','site')")).ok);
  assert.deepEqual(await query("UPDATE churches SET archivedDate=NULL WHERE id='c'"), { ok: false, code: "ER_DUP_ENTRY" });
  assert((await query("DELETE FROM demoOwnedRoutes WHERE entityId='site'")).ok);
  assert((await query("UPDATE churches SET archivedDate=NULL WHERE id='c'")).ok);
  assert.deepEqual(await query("INSERT INTO demoOwnedRoutes(kind,routeKey,churchId,entityId) VALUES('site','EXAMPLE','s','site')"), {
    ok: false, code: "ER_DUP_ENTRY",
  });
});

test("Commons ranking preserves fractional weights and extracts translated submission names", async (t) => {
  const { execute } = open(t);
  const result = await execute({
    module: "commons", op: "query",
    sql: "SELECT round(1 / greatest(1, 4) * 60 + 1 / greatest(1, 2) * 40) AS score, greatest(0, -1) AS saves, json_unquote(json_extract(?, '$.name')) AS title",
    args: [JSON.stringify({name: "Aleluya – 歌"})]
  });
  assert.deepEqual(result.rows, [{ score: 35, saves: 0, title: "Aleluya – 歌" }]);
});

test("date intervals preserve the sign of a negative literal and of a bound parameter", async (t) => {
  const { execute } = open(t);
  const result = await execute({
    module: "membership",
    op: "query",
    sql: "SELECT DATE_ADD(?, INTERVAL -7 DAY) AS earlier, DATE_SUB(?, INTERVAL ? DAY) AS later",
    args: ["2026-12-15", "2026-12-15", -7],
  });
  assert.deepEqual(result.rows, [{ earlier: "2026-12-08 00:00:00", later: "2026-12-22 00:00:00" }]);
});
