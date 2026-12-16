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
function open(t, ttl) {
  const dir = mkdtempSync(join(tmpdir(), "gateway-test-"));
  const file = join(dir, "shared.sqlite");
  const db = new DatabaseSync(file);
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
  const { dir, layout, execute, db } = open(t);
  const wire = (v) => JSON.parse(JSON.stringify(v));
  let checkingLogin = false;
  let limitQueries = 0;
  const pool = createDemoDirectoryPool(async (req) => {
    if (checkingLogin && req.op === "query" && /^select .*loginAttempts/i.test(req.sql)) limitQueries++;
    return wire(await execute(wire(req)));
  });
  await exercise(db, dir, (phase) => { checkingLogin = phase === "login"; }, layout, undefined, pool);
  // One quota check for each of the two password sign-ins, irrespective of bucket count.
  assert.equal(limitQueries, 2);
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
