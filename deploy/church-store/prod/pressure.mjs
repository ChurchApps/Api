// CloudWatch aggregates only. Includes a complete Sunday even on a Sunday morning.
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
const end = Math.floor(Date.now() / 60000) * 60000;
const start = end - 8 * 86400000;
for (const fn of ["web", "church-store"]) {
  for (const [metric, stat] of [
    ["Invocations", "Sum"],
    ["ConcurrentExecutions", "Maximum"],
    ["Throttles", "Sum"],
  ]) {
    const samples = [];
    for (let t = start; t < end; t += 86400000) {
      const { Datapoints } = JSON.parse(
        execFileSync(
          "aws",
          [
            "cloudwatch",
            "get-metric-statistics",
            "--namespace",
            "AWS/Lambda",
            "--metric-name",
            metric,
            "--dimensions",
            "Name=FunctionName,Value=api-Prod-" + fn,
            "--statistics",
            stat,
            "--period",
            "60",
            "--start-time",
            new Date(t).toISOString(),
            "--end-time",
            new Date(t + 86400000).toISOString(),
            "--output",
            "json",
          ],
          { encoding: "utf8" },
        ),
      );
      for (const point of Datapoints) {
        assert(Number.isFinite(point[stat]) && point[stat] >= 0);
        samples.push(point[stat]);
      }
    }
    samples.sort((a, b) => a - b);
    if (metric === "Invocations") assert(samples.length && samples.at(-1) > 0);
    console.log(
      "Production minutes",
      fn,
      metric,
      JSON.stringify({
        reported: samples.length,
        p99: samples[Math.ceil(samples.length * 0.99) - 1],
        peak: samples.at(-1),
        ...(stat === "Sum" && { total: samples.reduce((a, b) => a + b, 0) }),
      }),
    );
  }
}
