// Crash only a disposable process against its own synthetic file. Its environment
// excludes demo credentials and the path is private to this trial.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { DatabaseSync, backup } from "node:sqlite";

export async function recovery(dir) {
  const file = join(dir, "interruption.sqlite");
  const child = spawnSync(
    process.execPath,
    [
      "-e",
      `
   const {DatabaseSync}=require("node:sqlite");
   const db=new DatabaseSync(process.argv[1]);
   db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE ledger(n INTEGER PRIMARY KEY); INSERT INTO ledger VALUES(1); BEGIN IMMEDIATE; INSERT INTO ledger VALUES(2)");
   process.kill(process.pid,"SIGKILL");
 `,
      file,
    ],
    { env: {}, timeout: 10000 }
  );
  assert.equal(child.signal, "SIGKILL");
  const db = new DatabaseSync(file),
    other = new DatabaseSync(file);
  const check = (conn, n) => assert.equal(conn.prepare("SELECT COUNT(*) n FROM ledger").get().n, n);
  try {
    check(db, 1);
    db.exec("BEGIN IMMEDIATE; INSERT INTO ledger VALUES(3)");
    other.exec("PRAGMA busy_timeout=25");
    check(other, 1);
    assert.throws(
      () => other.exec("INSERT INTO ledger VALUES(4)"),
      (e) => e.errcode === 5
    );
    const path = join(dir, "online.sqlite");
    await backup(other, path);
    db.exec("COMMIT");
    const copy = new DatabaseSync(path, { readOnly: true });
    try {
      check(copy, 1);
    } finally {
      copy.close();
    }
    check(other, 2);
    other.exec("INSERT INTO ledger VALUES(4)");
    check(db, 3);
  } finally {
    other.close();
    db.close();
  }
  console.log("Verified WAL recovery, concurrent reads, blocked writer, online backup and resumed writes");
}
