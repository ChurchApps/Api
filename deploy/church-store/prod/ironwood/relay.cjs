const { createHmac, timingSafeEqual } = require("node:crypto");
const https = require("node:https");
const assert = require("node:assert/strict");
function authorize({ body, mac }, env, now) {
  assert(typeof body === "string" && Buffer.byteLength(body) < 5000000);
  const { until, input } = JSON.parse(body);
  const admin = ["ironImport", "ironFreeze", "ironBackup"].includes(input.op);
  const digest = createHmac("sha256", admin ? env.MANAGE : env.AUTH)
    .update(body)
    .digest();
  assert(timingSafeEqual(digest, Buffer.from(mac, "hex")));
  assert(until > now && until <= now + 30000);
  assert(admin || ["health", "begin", "commit", "rollback", "query"].includes(input.op));
  assert(input.church === "Hchi650pfrH");
  return input;
}
exports.authorize = authorize;
exports.handler = async (event) => {
  try {
    const input = authorize(event, process.env, Date.now());
    const worker = process.env.WORKER_IP;
    const credentials = JSON.parse(process.env.TLS);
    return await new Promise((resolve, reject) => {
      const req = https.request(
        {
          host: worker,
          port: 443,
          method: "POST",
          path: "/v1",
          key: credentials.key,
          cert: credentials.client,
          ca: credentials.server,
          minVersion: "TLSv1.3",
          rejectUnauthorized: true,
          servername: "worker.prod.internal",
          signal: AbortSignal.timeout(input.op.startsWith("iron") ? 100000 : 9000),
        },
        (res) => {
          let size = 0;
          const chunks = [];
          res.on("data", (chunk) => {
            size += chunk.length;
            if (size > 5000000) res.destroy(Error("Oversized"));
            else chunks.push(chunk);
          });
          res.on("error", reject);
          res.on("end", () => {
            try {
              assert(res.statusCode === 200);
              resolve(JSON.parse(Buffer.concat(chunks).toString()));
            } catch {
              reject(Error("Reply"));
            }
          });
        },
      );
      req.on("error", reject);
      req.end(JSON.stringify(input));
    });
  } catch {
    return { ok: false, code: "PILOT_REJECTED" };
  }
};
