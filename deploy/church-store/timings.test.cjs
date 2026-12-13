const assert = require("node:assert/strict");
const { test } = require("node:test");
test("runtime telemetry emits only timings, counts and minute buckets", async () => {
  const { summarize } = await import("./timings.mjs");
  const event = (message) => ({ timestamp: 0, message });
  const report = "REPORT RequestId: abc-def\tDuration: ";
  assert.deepEqual(
    summarize([
      event("private"),
      event(report + "10.10 ms\tBilled Duration: 11 ms\tInit Duration: 60.9 ms\tprivate"),
      event(report + "20.0 ms"),
    ]),
    [{ utc: "1970-01-01T00:00", n: 2, p50: 10, p95: 20, max: 20, initializations: 1, maxInit: 61 }],
  );
});

test("service metrics exclude log text and sort UTC durations even when REPORT records are unavailable", async () => {
  const { serviceStats } = await import("./timings.mjs");
  const aws = (...args) => {
    assert(args.includes("AWS/Lambda") && args.includes("Name=FunctionName,Value=api-demo-web"));
    assert(args.includes("Duration"));
    return JSON.stringify({
      Datapoints: [90000, 0].map((time) => ({
        Timestamp: new Date(time).toISOString(),
        SampleCount: 6,
        Average: 40.8,
        Maximum: 77.2,
        other: "private",
      })),
    });
  };
  assert.deepEqual(serviceStats(aws, "api-demo-web", 123456789), [
    { utc: "1970-01-01T00:00", n: 6, mean: 41, max: 77 },
    { utc: "1970-01-01T00:01", n: 6, mean: 41, max: 77 },
  ]);
  assert.throws(() => serviceStats(aws, "api-Prod-web", 123456789));
});
