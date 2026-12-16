const { createHmac, timingSafeEqual } = require("node:crypto");
const https = require("node:https");
const assert = require("node:assert/strict");

const limit = 5000000;
const operations = new Set(["health", "begin", "commit", "rollback", "create", "query", "archive", "reactivate"]);
const dedicatedChurches = new Set(["hchi650pfrh", "2zsd14adye4"]);
const healthChurch = "REGCHECK001";

function authorize({ body, mac }, env, now) {
  assert(typeof body === "string" && Buffer.byteLength(body) < limit);
  assert(typeof mac === "string" && /^[a-f0-9]{64}$/.test(mac));
  const digest = createHmac("sha256", env.AUTH).update(body).digest();
  assert(timingSafeEqual(digest, Buffer.from(mac, "hex")));
  const { until, input } = JSON.parse(body);
  assert(Number.isSafeInteger(until) && until > now && until <= now + 30000);
  assert(typeof input.church === "string" && /^(?:[1-9][0-9]{0,2}|[a-zA-Z0-9_-]{8}(?:[a-zA-Z0-9_-]{3})?)$/.test(input.church));
  assert(!dedicatedChurches.has(input.church.toLowerCase()) && operations.has(input.op));
  assert((input.op === "health") === (input.church === healthChurch));
  if (input.op === "create") assert(input.church.length === 11 && Object.keys(input).length === 2);
  if (input.op === "archive" || input.op === "reactivate") {
    assert(/^[a-f0-9-]{36}$/.test(input.token));
    assert(input.digest === undefined || /^[a-f0-9]{64}$/.test(input.digest));
    assert(Object.keys(input).every(k => ["op", "church", "token", "digest"].includes(k)));
  }
  return input;
}

exports.authorize = authorize;
exports.handler = async (event) => {
  try {
    const input = authorize(event, process.env, Date.now());
    const credentials = JSON.parse(process.env.TLS);
    return await new Promise((resolve, reject) => {
      const req = https.request(
        {
          host: process.env.WORKER_IP,
          port: 443,
          method: "POST",
          path: "/v1",
          headers: { "Content-Type": "application/json" },
          key: credentials.key,
          cert: credentials.client,
          ca: credentials.server,
          minVersion: "TLSv1.3",
          rejectUnauthorized: true,
          servername: "registrations.prod.internal",
          signal: AbortSignal.timeout(9000),
        },
        (res) => {
          let size = 0;
          const chunks = [];
          res.on("data", (chunk) => {
            size += chunk.length;
            if (size > limit) res.destroy(Error("Oversized"));
            else chunks.push(chunk);
          });
          res.on("error", reject);
          res.on("end", () => {
            try {
              assert(res.statusCode === 200);
              resolve(JSON.parse(Buffer.concat(chunks).toString()));
            } catch {
              reject(Error("Invalid store reply"));
            }
          });
        },
      );
      req.on("error", reject);
      req.end(JSON.stringify(input));
    });
  } catch {
    return { ok: false, code: "STORE_REJECTED" };
  }
};
