// Single-file WAL under contention from four independent connection owners.
// All records are synthetic. The MySQL target is a newly allocated loopback schema.
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { DatabaseSync, backup } from "node:sqlite";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { statfsSync } from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { once } from "node:events";
import assert from "node:assert/strict";
const count = 15000;
const queries = [
  "SELECT u.id FROM users u WHERE u.email=?",
  "SELECT c.id FROM userChurches uc JOIN churches c ON c.id=uc.churchId WHERE uc.userId=? AND c.archivedDate IS NULL",
  "SELECT churchId FROM routes WHERE kind=? AND routeKey=?",
  "INSERT INTO accessLogs (id,userId,churchId) VALUES (?,?,?)",
  "UPDATE users SET attempts=attempts+1 WHERE id=?",
];
const ddl = [
  "CREATE TABLE users(id INT PRIMARY KEY,email VARCHAR(100) NOT NULL UNIQUE,attempts INT DEFAULT 0 NOT NULL)",
  "CREATE TABLE churches(id INT PRIMARY KEY,archivedDate DATETIME)",
  "CREATE TABLE userChurches(userId INT PRIMARY KEY,churchId INT NOT NULL)",
  "CREATE TABLE routes(kind VARCHAR(16), routeKey VARCHAR(90),churchId INT NOT NULL,PRIMARY KEY(kind,routeKey))",
  "CREATE TABLE accessLogs(id INT PRIMARY KEY,userId INT NOT NULL,churchId INT NOT NULL,loginTime DATETIME DEFAULT CURRENT_TIMESTAMP)",
  "CREATE INDEX idx_access ON accessLogs(churchId,loginTime)",
];
const email = (id) => "user" + id + "@example.invalid";
const host = (id) => "site" + id + ".invalid";
const open = (file) => {
  const db = new DatabaseSync(file);
  db.exec("PRAGMA busy_timeout=3000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL");
  return db;
};
if (!isMainThread) {
  const db = open(workerData.file),
    stmts = queries.map((q) => db.prepare(q));
  parentPort.on("message", ({ seq, which, args }) => {
    try {
      const s = stmts[which];
      const value = which < 3 ? Object.values(s.get(...args))[0] : s.run(...args).changes;
      parentPort.postMessage({ seq, value });
    } catch (err) {
      parentPort.postMessage({ seq, code: err.code, reason: err.errcode });
    }
  });
  parentPort.postMessage("ready");
}
async function dispatch(file) {
  const w = new Worker(new URL(import.meta.url), { workerData: { file }, execArgv: [] });
  const pending = new Map();
  await once(w, "message");
  w.on("message", ({ seq, value, code, reason }) => {
    const { resolve, reject } = pending.get(seq);
    pending.delete(seq);
    if (code) reject(Object.assign(Error(code), { code, reason }));
    else resolve(value);
  });
  let seq = 0;
  return {
    stop: () => w.terminate(),
    run: (which, args) =>
      new Promise((resolve, reject) => {
        pending.set(++seq, { resolve, reject });
        w.postMessage({ seq, which, args });
      }),
  };
}
export async function runLoad(config) {
  // Use the checked-out work volume. Linux /tmp may be memory-backed.
  assert.notEqual(statfsSync(process.cwd()).type, 0x01021994, "Benchmark requires disk");
  const dir = mkdtempSync(join(process.cwd(), ".trial-load-"));
  const file = join(dir, "synthetic.sqlite");
  const db = open(file),
    clients = [];
  const name = "sq_trial_" + randomBytes(8).toString("hex");
  let admin,
    pool,
    created = false;
  try {
    if (config) {
      assert(["localhost", "127.0.0.1"].includes(config.host));
      const mysql = (await import("mysql2/promise")).default;
      admin = await mysql.createConnection(config);
      await admin.query("CREATE DATABASE " + name);
      created = true;
      pool = mysql.createPool({ ...config, database: name, connectionLimit: 4 });
    }
    db.exec("BEGIN");
    for (const sql of ddl) {
      db.exec(sql);
      if (pool) await pool.query(sql);
    }
    for (let i = 0; i < count; i += 500) {
      const ids = Array.from({ length: 500 }, (_, n) => i + n);
      for (const [table, rows] of [
        ["users", ids.map((id) => [id, email(id), 0])],
        ["churches", ids.map((id) => [id, null])],
        ["userChurches", ids.map((id) => [id, id])],
        ["routes", ids.map((id) => ["domain", host(id), id])],
      ]) {
        const stmt = db.prepare("INSERT INTO " + table + " VALUES(" + rows[0].map(() => "?").join(",") + ")");
        for (const row of rows) stmt.run(...row);
        if (pool) await pool.query("INSERT INTO " + table + " VALUES ?", [rows]);
      }
    }
    db.exec("COMMIT");
    const single = join(dir, "writer.sqlite");
    await backup(db, single);
    for (const path of [file, single]) for (let i = 0; i < 4; i++) clients.push(await dispatch(path));
    const results = [];
    const acknowledged = { mysql: [0, 0], sqlite: [0, 0], writer: [0, 0] };
    let key = 0;
    const sqlite = async (i, q, args) => clients[i % 4].run(q, args);
    const writer = async (i, q, args) => clients[q < 3 ? 4 + (i % 3) : 7].run(q, args);
    const mysql = async (i, q, args) => {
      const [r] = await pool.execute(queries[q], args);
      return q < 3 ? Object.values(r[0])[0] : r.affectedRows;
    };
    const scenarios = [
      [1, 10, 1000],
      [16, 10, 5000],
      [64, 10, 5000],
      [64, 50, 5000],
    ];
    let expected = 0;
    for (const [parallel, writePercent, n] of scenarios) {
      expected += (n * writePercent) / 100;
      for (const engine of pool ? ["mysql", "sqlite", "writer"] : ["sqlite", "writer"]) {
        const run = { mysql, sqlite, writer }[engine];
        await Promise.all(Array.from({ length: 64 }, (_, i) => run(i, 0, [email(i)])));
        const times = [],
          reads = [],
          writes = [];
        let next = 0,
          errors = 0,
          busy = 0;
        const start = performance.now();
        await Promise.all(
          Array.from({ length: parallel }, async () => {
            while (next < n) {
              const i = next++,
                id = (i * 7919) % count;
              const q = i % 100 < writePercent ? 3 + (i % 2) : i % 3;
              const args = [[email(id)], [id], ["domain", host(id)], [++key, id, id], [0]][q];
              const t = performance.now();
              try {
                assert.equal(await run(i, q, args), q < 3 ? id : 1);
                if (q >= 3) acknowledged[engine][q - 3]++;
              } catch (e) {
                errors++;
                if (e.reason === 5) busy++;
              }
              const duration = performance.now() - t;
              times.push(duration);
              (q < 3 ? reads : writes).push(duration);
            }
          })
        );
        const elapsed = performance.now() - start;
        times.sort((a, b) => a - b);
        const p = (f) => Number(times[Math.ceil(n * f) - 1].toFixed(2));
        const tail = (arr) => Number(arr.sort((a, b) => a - b)[Math.ceil(arr.length * 0.95) - 1].toFixed(2));
        results.push({
          read95: tail(reads),
          write95: tail(writes),
          engine,
          parallel,
          writePercent,
          n,
          errors,
          busy,
          ops: Math.round((n * 1000) / elapsed),
          p50: p(0.5),
          p95: p(0.95),
          p99: p(0.99),
          max: p(1),
        });
      }
    }
    const verify =
      "SELECT (SELECT COUNT(*) FROM accessLogs) logs,(SELECT SUM(attempts) FROM users WHERE id=0) increments";
    const check = (engine, row) =>
      assert.deepEqual(
        [Number(row.logs), Number(row.increments)],
        acknowledged[engine],
        engine + " committed count differs from acknowledgements"
      );
    if (pool) check("mysql", (await pool.query(verify))[0][0]);
    for (const engine of ["writer", "sqlite"]) {
      const live = engine === "writer" ? open(single) : db;
      try {
        check(engine, live.prepare(verify).get());
        const copy = join(dir, engine + "-backup.sqlite");
        await backup(live, copy);
        const recovered = new DatabaseSync(copy, { readOnly: true });
        try {
          check(engine, recovered.prepare(verify).get());
          assert.equal(recovered.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
        } finally {
          recovered.close();
        }
      } finally {
        if (live !== db) live.close();
      }
    }
    if (results.some((r) => r.errors)) {
      console.error(JSON.stringify({ acknowledged, expected, results }));
      throw new Error("Synthetic workload contained failed requests");
    }
    for (const engine of pool ? ["mysql", "sqlite", "writer"] : ["sqlite", "writer"])
      assert.deepEqual(acknowledged[engine], [expected / 2, expected / 2]);
    return { results, verifiedWrites: expected, churches: count };
  } finally {
    await Promise.all(clients.map((c) => c.stop()));
    db.close();
    rmSync(dir, { recursive: true, force: true });
    if (pool) await pool.end();
    if (created) await admin.query("DROP DATABASE " + name);
    if (admin) await admin.end();
  }
}
if (isMainThread && process.argv[2] === "isolated-ec2") {
  const report = await runLoad();
  console.log(JSON.stringify(report));
}
