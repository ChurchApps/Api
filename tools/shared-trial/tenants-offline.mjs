import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFileSync, closeSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import lifecycle from "../../deploy/church-store/lifecycle.cjs";
import { columnsFor, ident, sqliteRows, verifyTable } from "../church-store/transfer-core.mjs";

const [dir, root, extra] = process.argv.slice(2);
assert(dir && root && !extra, "Expected staged input directory and offline church volume");
process.umask(0o077);
process.env.STORE_BACKUP_STAGE = "demo";
const planPath = join(dir, "plan.json");
const digest = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
const meta = JSON.parse(readFileSync(planPath, "utf8"));
const output = join(dir, "applied");
mkdirSync(output);
const lock = lifecycle.lockStore(root);
const temp = mkdtempSync(join(root, ".tenant-staging-"));
const stat = (path) => lstatSync(path, { throwIfNoEntry: false });
const pathFor = (table, version) => ident(lifecycle.physical(table.module, table.name, version));
function sync(path) {
  const fd = openSync(path, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function reconcile(old, target, church, merge) {
  const source = lifecycle.verify(old, church);
  const dest = lifecycle.verify(target, church);
  if (!merge) assert.deepEqual(source.layout, dest.layout, "Pre-existing destination layout differs");
  for (const table of source.layout) {
    const existing = sqliteRows(old, table, church);
    const latest = dest.layout.find(({ module, name }) => table.module === module && table.name === name);
    if (!latest && !existing.length && merge) continue;
    const label = table.module + "." + table.name;
    assert(latest && table.columns.every((c) => latest.columns.some((x) => x.name === c.name && x.kind === c.kind)), `Cannot preserve old columns in ${label}`);
    if (!merge) {
      verifyTable(table, existing, sqliteRows(target, latest, church));
      continue;
    }
    if (!existing.length) continue;
    const primary = table.columns.map((c, index) => c.pk ? index : -1).filter((index) => index >= 0);
    assert(primary.length, `No primary key for v1 merge in ${label}`);
    const physical = pathFor(latest, dest.physicalVersion);
    const columns = columnsFor(table);
    const select = target.prepare(`SELECT ${columns} FROM ${physical} WHERE ${primary.map((i) => `${ident(table.columns[i].name)}=?`).join(" AND ")}`);
    select.setReadBigInts(true);
    select.setReturnArrays(true);
    const insert = target.prepare(`INSERT INTO ${physical} (${columns}) VALUES (${table.columns.map(() => "?").join(",")})`);
    for (const row of existing) {
      const key = primary.map((i) => row[i]);
      if (!select.get(...key)) insert.run(...row);
      verifyTable(table, [row], select.all(...key));
    }
  }
  lifecycle.verify(target, church);
}

try {
  const receipts = [];
  for (const { id, engine, archived, checksum } of meta.candidates) {
    assert.match(id, /^[A-Za-z0-9_-]{11}$/);
    assert([null, "mysql", "sqlite"].includes(engine));
    const name = id + ".sqlite";
    const input = join(dir, name), future = join(temp, name), destination = join(root, name);
    assert(stat(input)?.isFile() && digest(input) === checksum);
    if (archived && engine !== "sqlite" && stat(join(root, id + ".frozen"))) {
      receipts.push({ id, skipped: "retired SQLite file" });
      continue;
    }
    assert(!stat(join(root, id + ".frozen")), `Existing fence for ${id}`);
    copyFileSync(input, future);
    const next = new DatabaseSync(future);
    try {
      lifecycle.verify(next, id);
      if (stat(destination)) {
        assert(stat(destination).isFile(), `Unexpected church file for ${id}`);
        const previous = new DatabaseSync(destination, { readOnly: true });
        try {
          const merge = engine === "sqlite";
          next.exec("BEGIN IMMEDIATE");
          reconcile(previous, next, id, merge);
          next.exec("COMMIT");
        } finally {
          previous.close();
        }
      } else assert(engine !== "sqlite", `Missing existing SQLite file for ${id}`);
      assert.equal(next.prepare("PRAGMA journal_mode=DELETE").get().journal_mode, "delete");
    } finally {
      next.close();
    }
    if (stat(destination)) {
      await lifecycle.snapshot(destination, id, join(root, "backups"), "pre-upgrade");
      const previous = new DatabaseSync(destination);
      try { assert.equal(previous.prepare("PRAGMA journal_mode=DELETE").get().journal_mode, "delete"); }
      finally { previous.close(); }
    }
    for (const suffix of ["-journal", "-wal", "-shm"]) assert(!stat(destination + suffix), `Live journal remains for ${id}`);
    sync(future);
    renameSync(future, destination);
    sync(root);
    const verified = new DatabaseSync(destination, { readOnly: true });
    try { lifecycle.verify(verified, id); } finally { verified.close(); }
    copyFileSync(destination, join(output, name));
    receipts.push({ id, checksum: digest(destination) });
    console.log("Verified installed tenant", id);
  }
  writeFileSync(join(dir, "applied.json"), JSON.stringify({ plan: digest(planPath), churches: receipts }), { flag: "wx" });
} finally {
  lock.close();
  rmSync(temp, { recursive: true, force: true });
}
