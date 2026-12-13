import "reflect-metadata";
import { inspect, compareChecks } from "./validation.js";
import { replay, mutate, crossChurch } from "./replay.js";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { createConnection, type Connection } from "mysql2/promise";
import { localOptions } from "./mysql.js";
import {
  discover,
  exportFile,
  fromMysql,
  fromSqlite,
  ident,
  qualified,
  verify,
  modules,
  type Layout,
  type Snapshot,
} from "./bundle.js";

const [mode = "test", arg, fileArg, ...extra] = process.argv.slice(2);
assert.equal(process.env.SQLITE_LAB, "1", "Use church.sh to run the SQLite lab");
assert.equal(process.env.TZ, "UTC", "The SQLite lab runner pins TZ=UTC");
if (
  extra.length ||
  !(
    (mode === "test" && !arg) ||
    (mode === "--kiosk" && arg && !fileArg) ||
    (["export", "verify-restore"].includes(mode) && arg && fileArg)
  )
) {
  throw Error("Use church.sh [export|verify-restore CHURCH_ID ABSOLUTE_FILE]");
}
const church = fileArg ? arg : "CHU00000001",
  control = "CHU00000002";
assert.match(church, /^[A-Za-z0-9_-]{1,11}$/);
if (fileArg) assert(fileArg.startsWith("/") && fileArg.endsWith(".sqlite"), "Supply an absolute .sqlite file path");
const dir = mkdtempSync("/tmp/church-roundtrip-");
const scratch = "sqlite_lab_" + randomBytes(10).toString("hex");
const options = { ...localOptions(), dateStrings: true, jsonStrings: true, timezone: "Z", charset: "utf8mb4" };
const path = fileArg || dir + "/church.sqlite";

function readFile(layout: Layout) {
  const file = new DatabaseSync(path, { readOnly: true });
  try {
    const manifest = file.prepare("SELECT layout FROM labManifest").get();
    assert.equal(String(manifest?.layout), JSON.stringify(layout), "Schema mismatch");
    return fromSqlite(file, layout, church);
  } finally {
    file.close();
  }
}

async function replace(db: Connection, layout: Layout, id: string, data: Snapshot, failAt = -1) {
  await db.beginTransaction();
  try {
    for (const [i, t] of layout.tables.entries()) {
      if (i === failAt) throw Error("injected interruption");
      const rows = data.get(t.key)!;
      const owner = t.columns.findIndex((c) => c.name === "churchId");
      assert(
        rows.every((r) => r[owner] === id),
        "Mixed tenant " + t.key,
      );
      const table = ident(t.key);
      await db.query("DELETE FROM " + table + " WHERE BINARY churchId=?", [id]);
      for (let j = 0; j < rows.length; j += 50) {
        await db.query("INSERT INTO " + table + " (" + t.columns.map((c) => ident(c.name)).join(",") + ") VALUES ?", [
          rows.slice(j, j + 50),
        ]);
      }
    }
    verify(data, await fromMysql(db, layout, id, true));
    await db.commit();
  } catch (e) {
    await db.rollback();
    throw e;
  }
}

async function run() {
  const db = await createConnection(options);
  let created = false;
  try {
    await db.query("SET time_zone='+00:00'");
    const layout = await discover(db);
    await db.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
    await db.query("START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY");
    const baseline = await fromMysql(db, layout, church);
    const second = fileArg ? null : await fromMysql(db, layout, control);
    await db.commit();
    if (second) assert(second.get("membership_people")?.length, "Missing control church");
    assert(
      [...baseline.values()].some((rows) => rows.length),
      "Local church has no data",
    );
    for (const m of modules) {
      const sizes = layout.tables.filter((t) => t.module === m).map((t) => baseline.get(t.key)!.length);
      console.log(
        m,
        sizes.length,
        "tables,",
        sizes.filter(Boolean).length,
        "populated,",
        sizes.reduce((a, b) => a + b, 0),
        "rows",
      );
    }
    if (mode !== "verify-restore") exportFile(path, layout, baseline, church);
    const persisted = readFile(layout);
    if (mode !== "verify-restore") verify(baseline, persisted);
    console.log(
      "PASS: closed and reopened",
      layout.tables.length,
      "tables and",
      layout.indexes.length,
      "secondary indexes",
    );
    if (mode === "export") return;
    const original = inspect(layout, persisted);
    console.log("Source has", original.missing.size, "unresolved references in 11 relationship checks");
    const issues: Record<string, number> = {};
    for (const entry of original.missing) {
      const key = entry.split(":")[0];
      issues[key] = (issues[key] || 0) + 1;
    }
    console.log("Source reference counts", issues);
    if (!fileArg) {
      const otherPath = dir + "/control.sqlite";
      exportFile(otherPath, layout, second, control);
      await crossChurch(layout, church, path, control, otherPath);
      await replay(layout, church, path, baseline);
    }
    await db.query("CREATE DATABASE " + ident(scratch) + " CHARACTER SET utf8mb4");
    created = true;
    await db.query("USE " + ident(scratch));
    for (const t of layout.tables) {
      await db.query("CREATE TEMPORARY TABLE " + ident(t.key) + " LIKE " + qualified(t));
    }
    if (second) await replace(db, layout, control, second);
    await replace(db, layout, church, persisted);
    console.log("PASS: restored baseline to MySQL");
    if (mode === "verify-restore") {
      const restored = await fromMysql(db, layout, church, true);
      verify(persisted, restored);
      compareChecks(original, inspect(layout, restored));
      console.log("PASS: verified against temporary MySQL tables");
      return;
    }
    if (mode === "--kiosk") {
      const { kiosk } = await import("./kiosk.js");
      await kiosk(layout, church, path, arg);
    }
    // Exercise changes only in the exported file.
    await mutate(layout, church, path);
    const file = new DatabaseSync(path);
    try {
      assert.throws(() => file.prepare("UPDATE people SET churchId=?").run(control), /FOREIGN KEY/);
      file.exec("UPDATE donations SET memo='round-trip test' WHERE id=(SELECT min(id) FROM donations)");
    } finally {
      file.close();
    }
    const changed = readFile(layout);
    compareChecks(original, inspect(layout, changed));
    await assert.rejects(replace(db, layout, church, changed, layout.tables.length - 1), /injected interruption/);
    verify(baseline, await fromMysql(db, layout, church, true));
    verify(second, await fromMysql(db, layout, control, true));
    console.log("PASS: interrupted restore rolled back");
    await replace(db, layout, church, changed);
    const restored = await fromMysql(db, layout, church, true);
    verify(changed, restored);
    compareChecks(original, inspect(layout, restored));
    console.log("PASS: donation and allocation totals per currency, no new broken references");
    verify(second, await fromMysql(db, layout, control, true));
    console.log("PASS: second restore with SQLite changes and unchanged control church");
  } finally {
    try {
      if (created) await db.query("DROP DATABASE " + ident(scratch));
    } finally {
      await db.end();
    }
  }
}
try {
  await run();
} catch (e) {
  // mysql2 errors can include the SQL and entire rows. Never print those.
  const error = e as Error & { code?: string; sqlState?: string };
  console.error(
    error.sqlState ? [error.code, error.sqlState] : error.message.slice(0, 180),
    error.stack
      ?.split("\n")
      .filter((l) => l.includes("tools/sqlite-lab/"))
      .slice(-4),
  );
  process.exitCode = 1;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
