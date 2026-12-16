import { directory } from "./service.mjs";
import { createServer } from "node:https";
import { readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { DatabaseSync, backup } from "node:sqlite";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { registerLanguage } from "../../tools/shared-trial/language.mjs";
import assert from "node:assert/strict";
process.umask(0o077);
const bucket = process.env.BUCKET;
assert(/^api-demo-church-rolling-\d{12}-us-east-2$/.test(bucket));
assert.equal(process.cwd(), "/var/lib/directory");
const dbPath = "/var/lib/directory/shared.sqlite";
const service = directory(dbPath, { log: (event) => console.warn(JSON.stringify(event)) });
const read = new DatabaseSync(dbPath, { readOnly: true });
registerLanguage(read);
const tls = (file) => readFileSync("/opt/directory/" + file);
let saved = -1,
  weekly = 0,
  latest = 0,
  running;
try {
  weekly = Number(readFileSync("weekly.time", "utf8")) || 0;
} catch {}
async function snapshot() {
  const seq = service.writes;
  const rotate = Date.now() - weekly >= 7 * 86400000;
  if (!rotate && seq === saved) return;
  const tmp = "snapshot.tmp";
  rmSync(tmp, { force: true });
  try {
    await backup(read, tmp);
    const verify = new DatabaseSync(tmp, { readOnly: true });
    try {
      registerLanguage(verify);
      assert.equal(verify.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
    } finally {
      verify.close();
    }
    for (const key of ["demo/shared.sqlite", ...(rotate ? ["demo/weekly/shared.sqlite"] : [])]) {
      await promisify(execFile)(
        "/usr/bin/aws",
        [
          "s3api",
          "put-object",
          "--region",
          "us-east-2",
          "--bucket",
          bucket,
          "--key",
          key,
          "--body",
          tmp,
          "--server-side-encryption",
          "AES256",
          "--checksum-algorithm",
          "SHA256",
          "--no-cli-pager",
        ],
        { timeout: 90000 },
      );
    }
    latest = Date.now();
    saved = seq;
    if (rotate) {
      weekly = latest;
      writeFileSync("weekly.time", String(weekly), { flush: true });
    }
  } finally {
    rmSync(tmp, { force: true });
  }
}
function save() {
  return (running ??= snapshot().finally(() => {
    running = null;
  }));
}
await save();
setInterval(() => save().catch(() => console.error("Snapshot failed")), 15 * 60000);
const server = createServer(
  {
    cert: tls("server.pem"),
    key: tls("server.key"),
    ca: tls("client.pem"),
    requestCert: true,
    rejectUnauthorized: true,
    minVersion: "TLSv1.3",
  },
  async (req, res) => {
    try {
      assert(req.method === "POST" && req.url === "/v1" && req.socket.authorized);
      let size = 0;
      const parts = [];
      for await (const part of req) {
        size += part.length;
        assert(size <= 5000000);
        parts.push(part);
      }
      const input = JSON.parse(Buffer.concat(parts).toString());
      const reply = await service.execute(input);
      if (input.op === "health") Object.assign(reply, { latest, weekly, saved, bytes: statSync(dbPath).size });
      const body = JSON.stringify(reply);
      assert(Buffer.byteLength(body) < 5500000);
      res.setHeader("Cache-Control", "no-store");
      res.end(body);
    } catch {
      res.writeHead(400).end();
    }
  },
);
server.requestTimeout = 10000;
server.listen(8080);
