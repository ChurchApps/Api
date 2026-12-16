// Demo only. Output numeric counts and latency percentiles, never raw log events.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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

// The web role may have no runtime REPORT records. CloudWatch service
// metrics are independent of application logging and contain no request data.
export function serviceStats(aws, group, end) {
  assert(["api-demo-web", "api-demo-church-store", "api-demo-directory"].includes(group));
  const { Datapoints } = JSON.parse(
    aws(
      "cloudwatch",
      "get-metric-statistics",
      "--namespace",
      "AWS/Lambda",
      "--metric-name",
      "Duration",
      "--dimensions",
      "Name=FunctionName,Value=" + group,
      "--period",
      "60",
      "--statistics",
      "SampleCount",
      "Average",
      "Maximum",
      "--start-time",
      new Date(end - 45 * 60000).toISOString(),
      "--end-time",
      new Date(end).toISOString(),
      "--output",
      "json",
    ),
  );
  assert(Datapoints.length);
  return Datapoints.map(({ Timestamp, SampleCount, Average, Maximum }) => ({
    utc: new Date(Timestamp).toISOString().slice(0, 16),
    n: Number(SampleCount),
    mean: Math.round(Average),
    max: Math.round(Maximum),
  })).sort((a, b) => a.utc.localeCompare(b.utc));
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
  assert.equal(process.env.DEMO_DIRECTORY_ACTIVE, "1");
  const groups = ["api-demo-web", "api-demo-church-store", "api-demo-directory"];
  for (const group of groups) {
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
      console.log(group, "runtime REPORT unavailable. Checking Lambda Duration without initialization time.");
      try {
        const rows = serviceStats(aws, group, end);
        for (const row of rows) console.log(JSON.stringify(row));
      } catch {
        console.warn("::warning::No historical Lambda durations available for " + group);
        if (group !== "api-demo-web") {
          ok = false;
          continue;
        }
        // Report current public round trips separately if historical
        // telemetry is unavailable to this demo role.
        for (let i = 0; i < 3; i++) {
          const start = performance.now();
          const response = await fetch("https://api.demo.churchapps.org/health", {
            redirect: "error",
            signal: AbortSignal.timeout(12000),
          });
          assert(response.ok && (await response.json()).environment === "demo");
          console.log("Live web health check in ms", Math.round(performance.now() - start));
        }
      }
    }
  }
  if (!ok) process.exitCode = 1;
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) await main();
