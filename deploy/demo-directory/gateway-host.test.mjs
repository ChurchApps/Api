import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { checkpoints, copyObject, source } from "./gateway-host.mjs";

const week = 7 * 86400000;
const current = "production/shared.sqlite";
const weekly = "production/weekly/shared.sqlite";
const biweekly = "production/biweekly/shared.sqlite";

// Stamps are written to the worker's directory, so each fixture runs in its own.
function fixture(t) {
  const home = process.cwd();
  const dir = mkdtempSync(join(tmpdir(), "checkpoint-test-"));
  process.chdir(dir);
  const db = new DatabaseSync("shared.sqlite");
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE t(id TEXT)");
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  t.mock.method(console, "error", () => {});
  const s3 = new Map();
  const log = [];
  const fail = {};
  const open = [];
  t.after(() => {
    for (const src of open) src.read.close();
    db.close();
    process.chdir(home);
    rmSync(dir, { recursive: true, force: true });
  });
  const rows = (key) => {
    writeFileSync("inspect.sqlite", s3.get(key));
    const copy = new DatabaseSync("inspect.sqlite");
    try { return copy.prepare("SELECT id FROM t ORDER BY rowid").all().map((row) => row.id); } finally { copy.close(); }
  };
  // A new worker process reads the stamps again.
  const start = () => {
    const src = source("shared", "shared.sqlite");
    open.push(src);
    return checkpoints({
      sources: [src], service: { writes: 0 }, bucket: "test", prefix: "production", verify: async () => {},
      async upload(_bucket, key, file) {
        log.push(key);
        if (fail.before === key) throw Error("refused");
        s3.set(key, readFileSync(file));
        if (fail.after === key) throw Error("lost response");
      },
      async copy(_bucket, from, to) {
        log.push(to);
        if (fail.before === to) throw Error("An error occurred (AccessDenied) when calling the CopyObject operation");
        s3.set(to, s3.get(from));
        if (fail.after === to) throw Error("lost response");
      },
    });
  };
  return {
    s3, log, fail, rows, start,
    write: (id) => db.prepare("INSERT INTO t VALUES(?)").run(id),
    advance: (ms) => (now += ms),
  };
}

test("the directory seeds two copies, then moves the old weekly copy before each refresh", async (t) => {
  const store = fixture(t);
  const worker = store.start();
  store.write("first");
  await worker.save();
  assert.deepEqual(store.log.splice(0), [current, weekly]);
  store.write("second");
  await worker.save();
  assert.deepEqual(store.log.splice(0), [current]);
  store.advance(week);
  await worker.save();
  assert.deepEqual(store.log.splice(0), [current, biweekly, weekly]);
  assert.deepEqual([store.rows(biweekly), store.rows(weekly)], [["first"], ["first", "second"]]);
  store.write("third");
  store.advance(week);
  await store.start().save();
  assert.deepEqual([store.rows(biweekly), store.rows(weekly)], [["first", "second"], ["first", "second", "third"]]);
});

test("a snapshot under steady writes copies the file once and the next checkpoint sees those writes", async (t) => {
  const home = process.cwd();
  const dir = mkdtempSync(join(tmpdir(), "checkpoint-writes-"));
  process.chdir(dir);
  const db = new DatabaseSync("shared.sqlite");
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE t(id TEXT); CREATE TABLE filler(b BLOB)");
  // Several 1,024-page steps, so commits land between them.
  db.exec("WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM c WHERE i<8000) INSERT INTO filler SELECT zeroblob(3900) FROM c");
  const src = source("shared", "shared.sqlite");
  t.after(() => {
    src.read.close();
    db.close();
    process.chdir(home);
    rmSync(dir, { recursive: true, force: true });
  });
  const counts = [];
  const { save, status } = checkpoints({
    sources: [src], service: { writes: 0 }, bucket: "test", prefix: "production", verify: async () => {},
    async upload(_bucket, _key, file) {
      const copy = new DatabaseSync(file, { readOnly: true });
      try {
        assert.equal(copy.prepare("PRAGMA quick_check").get().quick_check, "ok");
        counts.push(copy.prepare("SELECT count(*) AS n FROM t").get().n);
      } finally { copy.close(); }
    },
    copy: async () => {},
  });
  let writing = true, commits = 0;
  const writer = (async () => {
    while (writing) {
      db.exec("INSERT INTO t VALUES('x')");
      commits++;
      await new Promise(setImmediate);
    }
  })();
  const outcome = await Promise.race([save().then(() => "saved"), sleep(10000, "restarting", { ref: false })]);
  writing = false;
  await writer;
  assert.equal(outcome, "saved");
  assert(commits > 0 && !src.read.isTransaction);
  assert.equal(status().clean, false);
  await save();
  assert.equal(counts.at(-1), commits);
  assert(status().clean);
});

test("a failed copy never stops the directory or replaces the weekly copy", async (t) => {
  const store = fixture(t);
  store.write("first");
  await store.start().save();
  store.write("second");
  store.advance(week);
  for (const kind of ["before", "after"]) {
    store.fail[kind] = biweekly;
    // Startup awaits this checkpoint, so it must resolve.
    const worker = store.start();
    await worker.save();
    assert(worker.status().clean && worker.status().weekly > 0);
    assert.deepEqual([store.rows(current), store.rows(weekly)], [["first", "second"], ["first"]]);
    delete store.fail[kind];
  }
  assert.match(console.error.mock.calls[0].arguments[0], /^Two-week copy failed for shared \(AccessDenied\)/);
  await store.start().save();
  assert.deepEqual([store.rows(biweekly), store.rows(weekly)], [["first"], ["first", "second"]]);
});

for (const restart of [true, false]) {
  test("interrupted weekly refreshes keep the old generation, " + (restart ? "after a restart" : "in the same process"), async (t) => {
    const store = fixture(t);
    let worker = store.start();
    const next = () => { if (restart) worker = store.start(); return worker.save(); };
    store.write("first");
    await worker.save();
    store.write("second");
    store.advance(week);
    for (const kind of ["before", "after"]) {
      store.fail[kind] = weekly;
      await assert.rejects(next(), /refused|lost response/);
      delete store.fail[kind];
      assert.deepEqual(store.rows(biweekly), ["first"]);
    }
    // S3 now holds the replacement although no stamp recorded it.
    assert.deepEqual(store.rows(weekly), ["first", "second"]);
    store.write("third");
    await next();
    assert.deepEqual([store.rows(biweekly), store.rows(weekly)], [["first"], ["first", "second", "third"]]);
  });
}

test("a lost weekly stamp cannot rewind a later move", async (t) => {
  const store = fixture(t);
  store.write("first");
  await store.start().save();
  const stale = readFileSync("weekly.time");
  const worker = store.start();
  for (const id of ["second", "third"]) {
    store.write(id);
    store.advance(week);
    await worker.save();
    writeFileSync("weekly.time", stale);
  }
  assert.deepEqual(store.rows(biweekly), ["first", "second"]);
  await store.start().save();
  assert.deepEqual(store.rows(biweekly), ["first", "second"]);
});

test("the S3 copy pins the source generation, keeps encryption and confirms the checksum", async () => {
  const calls = [];
  let checksum = "sum";
  const run = async (command, args) => {
    assert.equal(command, "/usr/bin/aws");
    calls.push(args);
    return { stdout: JSON.stringify(args[1] === "head-object"
      ? { ETag: '"tag"', ChecksumSHA256: "sum" } : { CopyObjectResult: { ChecksumSHA256: checksum } }) };
  };
  await copyObject("bucket", weekly, biweekly, run);
  assert.deepEqual(calls.map((args) => args[1]), ["head-object", "copy-object"]);
  const option = (name) => calls[1][calls[1].indexOf(name) + 1];
  assert.equal(option("--key"), biweekly);
  assert.equal(option("--copy-source"), "bucket/" + weekly);
  assert.equal(option("--copy-source-if-match"), '"tag"');
  assert.equal(option("--metadata-directive"), "COPY");
  assert.equal(option("--server-side-encryption"), "AES256");
  checksum = undefined;
  await assert.rejects(copyObject("bucket", weekly, biweekly, run));
});
