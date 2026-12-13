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
