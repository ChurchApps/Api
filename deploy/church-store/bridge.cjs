// IAM only. The private IP is pinned by the stack. Rollout rotates both identities.
const { isIPv4 } = require("node:net");
const { request } = require("node:https");

function post(host, body, credentials, port = 8080) {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host,
        port,
        path: "/v1",
        method: "POST",
        headers: { "content-type": "application/json", "cache-control": "no-store" },
        ca: credentials.server,
        cert: credentials.client,
        key: credentials.key,
        servername: "worker.demo.internal",
        rejectUnauthorized: true,
        minVersion: "TLSv1.3",
        signal: AbortSignal.timeout(7000),
      },
      (res) => {
        res.on("error", reject);
        const chunks = [];
        let size = 0;
        res.on("data", (chunk) => {
          size += chunk.length;
          if (size > 6000000) res.destroy(Error("Oversized response"));
          else chunks.push(chunk);
        });
        res.on("end", () => {
          if (res.statusCode === 200) resolve(Buffer.concat(chunks).toString());
          else reject(Error("Worker response failed"));
        });
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

exports.handler = async (event) => {
  const worker = process.env.WORKER_IP;
  const host = Number(worker?.split(".")[3]);
  if (!isIPv4(worker) || !worker.startsWith("10.94.0.") || host < 4 || host > 126) {
    throw Error("Invalid private SQLite worker address");
  }
  const body = JSON.stringify(event);
  if (!body || Buffer.byteLength(body) > 5000000) throw Error("Invalid SQLite worker request");
  try {
    if (process.env.WORKER_TLS) {
      const credentials = JSON.parse(process.env.WORKER_TLS);
      if (!credentials.server || !credentials.client || !credentials.key) throw Error("Missing certificates");
      return JSON.parse(await post(worker, body, credentials));
    }
    // A newly created empty stack can only answer health checks until its first rollout.
    if (event?.op === "health") {
      const response = await fetch("http://" + worker + ":8080/v1", {
        method: "POST",
        body: '{"op":"health"}',
        redirect: "error",
        signal: AbortSignal.timeout(7000),
      });
      if (response.ok) return await response.json();
    }
  } catch {
    // Do not include parser errors, credentials or response bodies in Lambda logs.
  }
  throw Error("SQLite worker unavailable");
};
exports.post = post;
