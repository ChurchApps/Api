const test = require("node:test");
const assert = require("node:assert/strict");
const { createHmac } = require("node:crypto");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");

// The deployed relay is bridge.cjs up to its handler, followed by relay.cjs. Supply that prefix here.
function load(post) {
  const module = { exports: {} };
  const source = readFileSync(join(__dirname, "relay.cjs"), "utf8");
  new Function("exports", "require", "isIPv4", "post", source)(module.exports, require, require("node:net").isIPv4, post);
  return module.exports.handler;
}

test("the relay names each failure and never logs the request or the error text", async (t) => {
  process.env.AUTH = "fixture-auth";
  process.env.WORKER_IP = "10.95.0.140";
  process.env.WORKER_TLS = "{}";
  const logged = [];
  t.mock.method(console, "error", (line) => logged.push(line));
  const body = JSON.stringify({ input: { op: "query", sql: "private statement" }, until: Date.now() + 20000 });
  const event = { body, mac: createHmac("sha256", process.env.AUTH).update(body).digest("hex") };
  const failures = [
    [Object.assign(Error("private"), { name: "TimeoutError", code: 23 }), "timeout"],
    [Object.assign(Error("private"), { name: "AbortError", code: "ABORT_ERR" }), "timeout"],
    [Object.assign(Error("private"), { code: "ECONNREFUSED" }), "ECONNREFUSED"],
    [Error("Worker response failed"), "Worker response failed"],
    [Error("private"), "rejected request"],
  ];
  for (const [error, reason] of failures) {
    await assert.rejects(load(async () => { throw error; })(event), { message: "Production directory unavailable" });
    assert.equal(logged.pop(), "Directory relay failure: " + reason);
  }
  await assert.rejects(load(async () => "private, not JSON")(event), { message: "Production directory unavailable" });
  assert.equal(logged.pop(), "Directory relay failure: invalid JSON");
  assert.deepEqual(await load(async () => '{"ok":true}')(event), { ok: true });
  assert.equal(logged.length, 0);
});
