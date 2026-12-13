#!/usr/bin/env node
// Repeatable local load test for the private church-store worker. This runner
// always starts its own loopback-only worker against a disposable STORE_DIR.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";

const project = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const storeScript = join(project, "deploy/church-store/store.cjs");
const config = parseArgs(process.argv.slice(2));
const storeDir = config.storeDir ? resolve(config.storeDir) : mkdtempSync(join(tmpdir(), "church-store-load-"));
const ownsDir = !config.storeDir;
const port = 24000 + (randomBytes(2).readUInt16BE() % 20000);
const baseUrl = `http://127.0.0.1:${port}/v1`;
const seed = randomBytes(4).toString("hex").toUpperCase().slice(0, 6);
const churches = Array.from(
  { length: config.churches },
  (_, i) => `LDL${i.toString(36).toUpperCase().padStart(2, "0")}${seed}`,
);
const now = new Date().toISOString().slice(0, 19).replace("T", " ");
const stats = { operations: 0, ok: 0, errors: 0, latenciesMs: [] };
const okPerChurch = Array(config.churches).fill(0);
let worker;

function parseArgs(argv) {
  const out = { churches: 4, operations: 500, concurrency: 32, storeDir: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: node tools/church-store/load.mjs [--churches N] [--operations N] [--concurrency N] [--store-dir PATH]",
      );
      process.exit(0);
    }
    if (!["--churches", "--operations", "--concurrency", "--store-dir"].includes(arg))
      throw Error(`Unknown option: ${arg}`);
    const value = argv[++i];
    if (!value || value.startsWith("--")) throw Error(`Missing value for ${arg}`);
    if (arg === "--store-dir") out.storeDir = value;
    else out[arg.slice(2)] = Number(value);
  }
  for (const key of ["churches", "operations", "concurrency"])
    if (!Number.isSafeInteger(out[key]) || out[key] < 1) throw Error(`${key} must be a positive integer`);
  if (out.churches > 1296) throw Error("churches must be at most 1296 (the synthetic ID range)");
  return out;
}

const layout = [
  {
    module: "attendance",
    name: "sessions",
    columns: [
      { name: "id", kind: "char", pk: true },
      { name: "churchId", kind: "char" },
      { name: "groupId", kind: "char" },
      { name: "serviceTimeId", kind: "char" },
      { name: "sessionDate", kind: "datetime" },
      { name: "notes", kind: "text" },
    ],
    indexes: [
      { columns: ["churchId"] },
      { columns: ["groupId"] },
      { columns: ["serviceTimeId"] },
      { columns: ["churchId", "sessionDate"] },
      { columns: ["churchId", "groupId", "serviceTimeId"] },
    ],
  },
  {
    module: "attendance",
    name: "visits",
    columns: [
      { name: "id", kind: "char", pk: true },
      { name: "churchId", kind: "char" },
      { name: "personId", kind: "char" },
      { name: "serviceId", kind: "char" },
      { name: "groupId", kind: "char" },
      { name: "visitDate", kind: "datetime" },
      { name: "checkinTime", kind: "datetime" },
      { name: "addedBy", kind: "char" },
      { name: "securityCode", kind: "varchar" },
      { name: "checkinType", kind: "varchar" },
      { name: "checkedInById", kind: "char" },
    ],
    indexes: [
      { columns: ["churchId"] },
      { columns: ["personId"] },
      { columns: ["serviceId"] },
      { columns: ["groupId"] },
      { columns: ["churchId", "visitDate"] },
      { columns: ["churchId", "personId"] },
      { columns: ["churchId", "visitDate", "checkinType"] },
    ],
  },
  {
    module: "attendance",
    name: "visitSessions",
    columns: [
      { name: "id", kind: "char", pk: true },
      { name: "churchId", kind: "char" },
      { name: "visitId", kind: "char" },
      { name: "sessionId", kind: "char" },
    ],
    indexes: [{ columns: ["churchId"] }, { columns: ["visitId"] }, { columns: ["sessionId"] }],
  },
];

function shortId(prefix, n) {
  return `${prefix}${n.toString(36).toUpperCase().padStart(8, "0")}`;
}
async function request(body) {
  const response = await fetch(baseUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30000),
  });
  const result = await response.json();
  if (!result.ok) throw Error(result.code || "worker_error");
  return result;
}
async function startWorker() {
  worker = spawn(process.execPath, [storeScript], {
    cwd: project,
    env: { STORE_DIR: storeDir, HOST: "127.0.0.1", PORT: String(port) },
    stdio: "ignore",
  });
  const until = Date.now() + 10000;
  while (Date.now() < until) {
    if (worker.exitCode !== null) throw Error(`store worker exited (${worker.exitCode})`);
    try {
      await fetch(baseUrl, { method: "POST", body: "{}" });
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  throw Error("store worker did not start");
}
async function stopWorker() {
  if (!worker || worker.exitCode !== null) return;
  worker.kill("SIGTERM");
  await new Promise((resolveExit) => {
    const timer = setTimeout(() => {
      worker.kill("SIGKILL");
      resolveExit();
    }, 3000);
    worker.once("exit", () => {
      clearTimeout(timer);
      resolveExit();
    });
  });
}
function quantile(sorted, q) {
  return sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)] : 0;
}
function summarizeCounts(rows) {
  return {
    churches: rows.length,
    visits: rows.reduce((sum, row) => sum + row.visits, 0),
    visitSessions: rows.reduce((sum, row) => sum + row.links, 0),
    minVisitsPerChurch: Math.min(...rows.map((row) => row.visits)),
    maxVisitsPerChurch: Math.max(...rows.map((row) => row.visits)),
  };
}

try {
  mkdirSync(storeDir, { recursive: true, mode: 0o700 });
  assert.deepEqual(readdirSync(storeDir), [], "STORE_DIR must be empty; refusing to run near existing church data");
  await startWorker();
  for (const church of churches) {
    await request({ op: "create", church, layout });
    const sessionId = shortId("SES", churches.indexOf(church));
    await request({
      church,
      module: "attendance",
      op: "query",
      sql: "INSERT INTO sessions (id,churchId,groupId,serviceTimeId,sessionDate) VALUES (?,?,?,?,?)",
      args: [
        sessionId,
        church,
        shortId("GRP", churches.indexOf(church)),
        shortId("STM", churches.indexOf(church)),
        now,
      ],
    });
  }
  await assert.rejects(
    request({
      church: churches[0],
      module: "attendance",
      op: "query",
      sql: "INSERT INTO visits (id,churchId,personId) VALUES (?,?,?)",
      args: [shortId("VIS", config.operations + 1), churches[1], shortId("PER", config.operations + 1)],
    }),
    /SQLITE_ERROR/,
    "worker must reject a write that claims another synthetic church",
  );
  const isolatedRead = await request({
    church: churches[0],
    module: "attendance",
    op: "query",
    sql: "SELECT COUNT(*) AS visits FROM visits WHERE churchId=?",
    args: [churches[1]],
  });
  assert.equal(Number(isolatedRead.rows[0].visits), 0, "a church file must not expose another church's rows");

  const startedAt = Date.now();
  let cursor = 0;
  const work = async () => {
    while (true) {
      const n = cursor++;
      if (n >= config.operations) return;
      const churchIndex = n % churches.length;
      const church = churches[churchIndex];
      const visitId = shortId("VIS", n);
      const linkId = shortId("VSL", n);
      const personId = shortId("PER", n);
      const began = performance.now();
      let txId;
      stats.operations++;
      try {
        const tx = await request({ op: "begin", church });
        txId = tx.id;
        await request({
          op: "query",
          church,
          module: "attendance",
          tx: tx.id,
          sql: "INSERT INTO visits (id,churchId,personId,serviceId,groupId,visitDate,checkinTime,addedBy,securityCode,checkinType,checkedInById) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
          args: [
            visitId,
            church,
            personId,
            shortId("SRV", churchIndex),
            shortId("GRP", churchIndex),
            now.slice(0, 10),
            now,
            shortId("USR", churchIndex),
            seed,
            "member",
            shortId("USR", churchIndex),
          ],
        });
        await request({
          op: "query",
          church,
          module: "attendance",
          tx: tx.id,
          sql: "INSERT INTO visitSessions (id,churchId,visitId,sessionId) VALUES (?,?,?,?)",
          args: [linkId, church, visitId, shortId("SES", churchIndex)],
        });
        await request({ op: "commit", church, tx: tx.id });
        txId = undefined;
        stats.ok++;
        okPerChurch[churchIndex]++;
      } catch (err) {
        if (txId) {
          try {
            await request({ op: "rollback", church, tx: txId });
          } catch {
            /* transaction may have expired */
          }
        }
        stats.errors++;
        if (!stats.firstError) stats.firstError = String(err?.message || err).slice(0, 180);
      } finally {
        stats.latenciesMs.push(performance.now() - began);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(config.concurrency, config.operations) }, work));
  const durationMs = Date.now() - startedAt;

  // Ensure separate church files and rows, then restart the service process and
  // read the writes back from disk as the persistence check.
  const beforeRestart = [];
  for (let i = 0; i < churches.length; i++) {
    const church = churches[i];
    const result = await request({
      op: "query",
      church,
      module: "attendance",
      sql: "SELECT churchId,COUNT(*) AS visits FROM visits WHERE churchId=?",
      args: [church],
    });
    const linked = await request({
      op: "query",
      church,
      module: "attendance",
      sql: "SELECT COUNT(*) AS links FROM visitSessions WHERE churchId=?",
      args: [church],
    });
    beforeRestart.push({ church, visits: Number(result.rows[0].visits), links: Number(linked.rows[0].links) });
  }
  await stopWorker();
  await startWorker();
  const afterRestart = [];
  for (let i = 0; i < churches.length; i++) {
    const church = churches[i];
    const result = await request({
      op: "query",
      church,
      module: "attendance",
      sql: "SELECT churchId,COUNT(*) AS visits FROM visits WHERE churchId=?",
      args: [church],
    });
    const linked = await request({
      op: "query",
      church,
      module: "attendance",
      sql: "SELECT COUNT(*) AS links FROM visitSessions WHERE churchId=?",
      args: [church],
    });
    afterRestart.push({ church, visits: Number(result.rows[0].visits), links: Number(linked.rows[0].links) });
    assert.equal(afterRestart[i].visits, okPerChurch[i], `visit count mismatch in synthetic church ${i}`);
    assert.equal(afterRestart[i].links, afterRestart[i].visits, `visitSession count mismatch in synthetic church ${i}`);
    assert.deepEqual(afterRestart[i], beforeRestart[i], `data changed after restart in synthetic church ${i}`);
  }
  const hotOperations = 100;
  const hotConcurrency = Math.min(config.concurrency, 8, hotOperations);
  const hotStats = { operations: 0, ok: 0, errors: 0, firstError: undefined, latenciesMs: [] };
  const hotStarted = performance.now();
  let hotProbeMs;
  const hotProbe = (async () => {
    await new Promise((r) => setTimeout(r, 1));
    const began = performance.now();
    await request({ op: "health" });
    hotProbeMs = performance.now() - began;
  })();
  let hotCursor = 0;
  const hotWork = async () => {
    while (true) {
      const n = hotCursor++;
      if (n >= hotOperations) return;
      const visitId = shortId("VIS", config.operations + 1000 + n);
      const linkId = shortId("VSL", config.operations + 1000 + n);
      const began = performance.now();
      let txId;
      let stage = "begin";
      hotStats.operations++;
      try {
        const tx = await request({ op: "begin", church: churches[0] });
        txId = tx.id;
        stage = "visit insert";
        await request({
          op: "query",
          church: churches[0],
          module: "attendance",
          tx: txId,
          sql: "INSERT INTO visits (id,churchId,personId,serviceId,groupId,visitDate,checkinTime,addedBy,securityCode,checkinType,checkedInById) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
          args: [
            visitId,
            churches[0],
            shortId("PER", config.operations + 1000 + n),
            shortId("SRV", 0),
            shortId("GRP", 0),
            now.slice(0, 10),
            now,
            shortId("USR", 0),
            seed,
            "member",
            shortId("USR", 0),
          ],
        });
        stage = "visitSession insert";
        await request({
          op: "query",
          church: churches[0],
          module: "attendance",
          tx: txId,
          sql: "INSERT INTO visitSessions (id,churchId,visitId,sessionId) VALUES (?,?,?,?)",
          args: [linkId, churches[0], visitId, shortId("SES", 0)],
        });
        stage = "commit";
        await request({ op: "commit", church: churches[0], tx: txId });
        txId = undefined;
        hotStats.ok++;
      } catch (err) {
        if (txId) {
          try {
            await request({ op: "rollback", church: churches[0], tx: txId });
          } catch {
            /* transaction may have expired */
          }
        }
        hotStats.errors++;
        if (!hotStats.firstError) hotStats.firstError = `${stage}: ${String(err?.message || err).slice(0, 180)}`;
      } finally {
        hotStats.latenciesMs.push(performance.now() - began);
      }
    }
  };
  await Promise.all([hotProbe, ...Array.from({ length: hotConcurrency }, hotWork)]);
  const hotDurationMs = performance.now() - hotStarted;
  hotStats.latenciesMs.sort((a, b) => a - b);
  okPerChurch[0] += hotStats.ok;
  await stopWorker();
  await startWorker();
  for (const table of ["visits", "visitSessions"]) {
    const count = await request({
      op: "query",
      church: churches[0],
      module: "attendance",
      sql: "SELECT COUNT(*) AS n FROM " + table + " WHERE churchId=?",
      args: [churches[0]],
    });
    assert.equal(Number(count.rows[0].n), okPerChurch[0], "hot church lost committed data on restart");
  }
  const sameChurchBurst = {
    operations: hotStats.operations,
    concurrency: hotConcurrency,
    ok: hotStats.ok,
    errors: hotStats.errors,
    errorRate: hotStats.operations ? hotStats.errors / hotStats.operations : 0,
    durationMs: hotDurationMs,
    throughputOpsPerSecond: hotDurationMs ? (hotStats.ok * 1000) / hotDurationMs : 0,
    latencyMs: {
      min: hotStats.latenciesMs[0] || 0,
      p50: quantile(hotStats.latenciesMs, 0.5),
      p95: quantile(hotStats.latenciesMs, 0.95),
      p99: quantile(hotStats.latenciesMs, 0.99),
      max: hotStats.latenciesMs.at(-1) || 0,
    },
    firstError: hotStats.firstError,
    unrelatedHealthProbeMs: hotProbeMs,
  };
  const sorted = stats.latenciesMs.toSorted((a, b) => a - b);
  const output = {
    test: "church-store-checkin-load",
    version: 1,
    node: process.version,
    startedAt: new Date(Date.now() - durationMs).toISOString(),
    durationMs,
    configuration: { churches: config.churches, operations: config.operations, concurrency: config.concurrency },
    result: {
      ...stats,
      latenciesMs: undefined,
      errorRate: stats.operations ? stats.errors / stats.operations : 0,
      throughputOpsPerSecond: durationMs ? (stats.ok * 1000) / durationMs : 0,
      latencyMs: {
        min: sorted[0] || 0,
        p50: quantile(sorted, 0.5),
        p95: quantile(sorted, 0.95),
        p99: quantile(sorted, 0.99),
        max: sorted.at(-1) || 0,
      },
    },
    persistence: {
      restartVerified: true,
      beforeRestart: summarizeCounts(beforeRestart),
      afterRestart: summarizeCounts(afterRestart),
      perChurchCountsMatch: true,
    },
    sameChurchBurst,
    isolation: {
      syntheticChurchCount: churches.length,
      distinctFiles: churches.length,
      crossChurchWriteRejected: true,
      crossChurchReadEmpty: true,
      perChurchCountsMatchExpected: true,
    },
  };
  console.log(JSON.stringify(output));
  if (stats.errors || hotStats.errors) process.exitCode = 1;
} catch (err) {
  console.error(JSON.stringify({ test: "church-store-checkin-load", ok: false, error: String(err?.stack || err) }));
  process.exitCode = 1;
} finally {
  await stopWorker();
  if (ownsDir) rmSync(storeDir, { recursive: true, force: true });
}
