// Bounded traffic only to the synthetic trial endpoint. SigV4 on API Gateway.
import assert from "node:assert/strict";
import { SignatureV4 } from "@smithy/signature-v4";
import { Sha256 } from "@aws-crypto/sha256-js";
import { setTimeout as delay } from "node:timers/promises";
const base = process.argv[2],
  local = base === "http://127.0.0.1:8080";
assert(
  local ||
    (/^https:\/\/[a-z0-9]+\.execute-api\.us-east-2\.amazonaws\.com$/.test(base) &&
      process.env.GITHUB_ACTIONS === "true" &&
      process.env.GITHUB_REF === "refs/heads/main"),
);
const signer = local
  ? null
  : new SignatureV4({
      service: "execute-api",
      region: "us-east-2",
      sha256: Sha256,
      credentials: {
        accessKeyId: process.env.AWS_ACCESS_KEY_ID,
        secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
        sessionToken: process.env.AWS_SESSION_TOKEN,
      },
    });
async function request(op) {
  const url = new URL("/" + op, base);
  const headers = signer
    ? (
        await signer.sign({
          method: "POST",
          protocol: "https:",
          hostname: url.host,
          path: url.pathname,
          headers: { host: url.host },
          body: "",
        })
      ).headers
    : {};
  const r = await fetch(url, { method: "POST", headers, body: "", signal: AbortSignal.timeout(12000) });
  const body = await r.text();
  assert.equal(r.status, 200, "Trial HTTP " + r.status + " on " + op);
  if (op === "counts") {
    assert(/^\d+$/.test(body));
    return Number(body);
  }
  assert.equal(body, "pass");
}
for (let i = 0; ; i++) {
  try {
    await request("lookup");
    break;
  } catch (e) {
    if (i >= 30 || local) throw e;
    if (i % 6 === 0) console.log("Waiting for demo", e.message.slice(0, 60));
    await delay(5000);
  }
}
await request("login");
let count = await request("counts");
if (process.argv[3] === "recover") {
  const expected = Number(process.argv[4]);
  assert(Number.isSafeInteger(expected) && expected > 0);
  assert.equal(count, expected);
  await request("write");
  assert.equal(await request("counts"), count + 1);
  console.log("Verified previous acknowledgements after worker replacement", count);
  process.exit(0);
}
assert.equal(count, 0);
for (const [parallel, duration] of local
  ? [
      [4, 2],
      [16, 4],
    ]
  : [
      [4, 15],
      [16, 60],
      [32, 30],
    ]) {
  let n = 0,
    writes = 0,
    errors = 0;
  const samples = [];
  const start = performance.now();
  await Promise.all(
    Array.from({ length: parallel }, async () => {
      while (performance.now() - start < duration * 1000 && n < duration * 90 && errors < 25) {
        const i = n++,
          op = i % 20 === 0 ? "login" : i % 5 === 1 ? "write" : "lookup";
        const t = performance.now();
        try {
          await request(op);
          if (op === "write") writes++;
        } catch (e) {
          if (!errors++) console.log("First rejection", op, e.message.slice(0, 80));
        }
        samples.push(performance.now() - t);
        // Avoid load on other demo services. Budget 90 requests/sec across all lanes.
        await delay(Math.max(0, (parallel * 1000) / 90 - (performance.now() - t)));
      }
    }),
  );
  samples.sort((a, b) => a - b);
  const latency = (p) => Math.round(samples[Math.ceil(samples.length * p) - 1]);
  const rps = +((n * 1000) / (performance.now() - start)).toFixed(1);
  const stored = await request("counts");
  console.log(
    "Trial HTTP",
    JSON.stringify({
      parallel,
      n,
      errors,
      writes,
      stored: stored - count,
      rps,
      p50: latency(0.5),
      p95: latency(0.95),
      p99: latency(0.99),
    }),
  );
  assert.equal(stored - count, writes);
  count = stored;
  assert.equal(errors, 0);
}

console.log("Acknowledged writes", count);
