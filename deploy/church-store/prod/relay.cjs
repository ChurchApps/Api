// Temporary IAM-only function with a second, run-specific signature check.
// No database, user or signing credentials are stored in function configuration.
const crypto = require("node:crypto");
const https = require("node:https");
const { isIPv4 } = require("node:net");
const assert = require("node:assert/strict");
function authorize(event, env, now) {
  const { body, signature } = event;
  assert(typeof body === "string" && Buffer.byteLength(body) < 5000000);
  assert(now < Number(env.EXPIRES));
  assert(
    crypto.verify(
      null,
      Buffer.from(body),
      Buffer.from(env.VERIFY_KEY, "base64").toString(),
      Buffer.from(signature, "base64"),
    ),
  );
  const { worker, until, input, credentials } = JSON.parse(body);
  assert(until > now && until <= now + 60000);
  assert(
    worker === env.WORKER_IP && isIPv4(worker) && /^10\.95\.0\./.test(worker) && Number(worker.split(".")[3]) < 127,
  );
  assert(["health", "begin", "commit", "rollback", "create", "query"].includes(input.op));
  assert(input.op === "health" || (/^[a-zA-Z0-9_-]{11}$/.test(input.church) && input.church !== "CHU00000001"));
  return { worker, credentials, input };
}
exports.authorize = authorize;
exports.handler = async (event) => {
  try {
    const { worker, credentials, input } = authorize(event, process.env, Date.now());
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
          signal: AbortSignal.timeout(9000),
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
    return { ok: false, code: "CANARY_REJECTED" };
  }
};
