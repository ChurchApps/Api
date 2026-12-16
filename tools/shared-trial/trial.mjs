import "reflect-metadata";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { DatabaseSync, backup } from "node:sqlite";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { upgrade, latest } from "./schema.mjs";
import { copy, sourceConfig } from "./copy.mjs";
const demo = process.argv[2] === "demo";
assert(
  demo
    ? process.env.GITHUB_ACTIONS === "true" &&
        process.env.GITHUB_REPOSITORY === "ChurchApps/Api" &&
        process.env.GITHUB_REF === "refs/heads/main" &&
        process.env.AWS_REGION === "us-east-2"
    : process.argv[2] === "local",
);
assert(!process.env.AWS_LAMBDA_FUNCTION_NAME && !/prod/i.test(process.env.ENVIRONMENT ?? ""));
process.umask(0o077);
process.env.TZ = "UTC";
const dir = mkdtempSync(join(tmpdir(), "shared-trial-")),
  file = join(dir, "shared.sqlite");
let phase = "initialize",
  db;
try {
  db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; BEGIN IMMEDIATE");
  const rollbackDdl = new Map();
  const mysqlConfig = demo
    ? { host: "127.0.0.1", user: "root", password: "scratch", port: 13306 }
    : sourceConfig("membership", false);
  const captured = [];
  const result = await copy(db, demo, (p) => (phase = p), captured, rollbackDdl);
  db.exec("PRAGMA user_version=1;COMMIT");
  assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
  console.log("Verified copy", result, "bytes", statSync(file).size);
  phase = "upgrade";
  const layout = upgrade(db);
  // Require a published offline layout for every tenant table and column.
  for (const live of captured) {
    const published = layout.find((t) => t.name === live.name && t.module === live.module);
    assert(
      published && live.columns.every((c) => published.columns.some((p) => p.name === c.name && p.kind === c.kind)),
      "Outdated tenant layout: " + live.name,
    );
  }
  phase = "backup";
  const restored = join(dir, "restore.sqlite");
  await backup(db, restored);
  db.close();
  db = new DatabaseSync(restored);
  assert.deepEqual(upgrade(db), layout);
  assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
  assert.equal(db.prepare("PRAGMA user_version").get().user_version, latest);
  console.log("Verified restored copy");
  phase = "interruption";
  await (await import("./recovery.mjs")).recovery(dir);
  for (const key of Object.keys(process.env))
    if (key.endsWith("_CONNECTION_STRING") || key.startsWith("AWS_")) delete process.env[key];
  phase = "exercise";
  await (await import("./exercise.mjs")).exercise(db, dir, (p) => (phase = p), layout);
  phase = "rollback";
  const report = await (await import("./rollback.mjs")).rollback(db, mysqlConfig, rollbackDdl, dir);
  console.log("Verified rollback", JSON.stringify(report));
} catch (e) {
  console.error(
    "Trial stopped",
    phase,
    /^[A-Z_0-9]+$/.test(e.code) ? e.code : e.name,
    e.stack?.match(/(copy|exercise|trial|load)\.mjs:\d+/)?.[0],
  );
  if (!demo) console.error(e.message.slice(0, 110));
  process.exitCode = 1;
} finally {
  if (db?.isOpen) db.close();
  rmSync(dir, { recursive: true, force: true });
}
