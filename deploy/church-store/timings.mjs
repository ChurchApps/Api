// Demo only. Output numeric counts and latency percentiles, never raw log events.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createConnection } from "mysql2/promise";
import { pathToFileURL } from "node:url";

export function summarize(events) {
  const minutes = new Map();
  for (const event of events) {
    if (!Number.isSafeInteger(event.timestamp)) continue;
    const line = event.message || "";
    const match = /^REPORT RequestId:\s+[a-f0-9-]+\s+Duration:\s+([\d.]+) ms/.exec(line);
    if (!match) continue;
    const init = /\bInit Duration:\s+([\d.]+) ms/.exec(line);
    const minute = new Date(event.timestamp).toISOString().slice(0, 16);
    if (!minutes.has(minute)) minutes.set(minute, { durations: [], cold: [] });
    const row = minutes.get(minute);
    row.durations.push(Number(match[1]));
    if (init) row.cold.push(Number(init[1]));
  }
  const output = [];
  for (const [utc, { durations, cold }] of minutes) {
    durations.sort((a, b) => a - b);
    const q = (percentile) => Math.round(durations[Math.ceil(durations.length * percentile) - 1]);
    output.push({
      utc,
      n: durations.length,
      p50: q(0.5),
      p95: q(0.95),
      max: q(1),
      initializations: cold.length,
      maxInit: Math.round(Math.max(0, ...cold)),
    });
  }
  return output;
}

async function main() {
  assert(
    process.env.GITHUB_ACTIONS === "true" &&
      process.env.GITHUB_REF === "refs/heads/main" &&
      process.env.AWS_REGION === "us-east-2",
  );
  const aws = (...args) =>
    execFileSync("aws", args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 48 * 1024 * 1024,
    }).trim();
  const end = Date.now();
  let ok = true;
  for (const group of ["api-demo-web", "api-demo-church-store"]) {
    try {
      const { events } = JSON.parse(
        aws(
          "logs",
          "filter-log-events",
          "--log-group-name",
          "/aws/lambda/" + group,
          "--filter-pattern",
          '"REPORT RequestId:"',
          "--start-time",
          String(end - 45 * 60000),
          "--end-time",
          String(end),
          "--output",
          "json",
        ),
      );
      const rows = summarize(events);
      assert(rows.length);
      console.log(group, "per minute, milliseconds");
      for (const row of rows) console.log(JSON.stringify(row));
    } catch {
      console.error("Runtime report metrics unavailable for", group);
      ok = false;
    }
  }
  try {
    const url = aws(
      "ssm",
      "get-parameter",
      "--name",
      "/demo/membershipApi/connectionString",
      "--with-decryption",
      "--query",
      "Parameter.Value",
      "--output",
      "text",
    );
    const db = await createConnection(url);
    try {
      const [settings] = await db.query("SELECT @@max_connections AS capacity, @@session.wait_timeout AS idleSeconds");
      console.log(
        "MySQL session capacity",
        Number(settings[0].capacity),
        "idle timeout seconds",
        Number(settings[0].idleSeconds),
      );
      const [rows] = await db.query(
        "SHOW GLOBAL STATUS WHERE Variable_name IN ('Threads_connected','Threads_running','Max_used_connections','Connection_errors_max_connections','Uptime')",
      );
      for (const row of rows)
        if (/^[A-Za-z_]+$/.test(row.Variable_name)) console.log(row.Variable_name, Number(row.Value));
    } finally {
      await db.end();
    }
  } catch (error) {
    console.error(
      error.code === "ER_CON_COUNT_ERROR"
        ? "Demo MySQL refused a new connection at capacity"
        : "Demo MySQL counters unavailable",
    );
    ok = false;
  }
  if (!ok) process.exitCode = 1;
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) await main();
