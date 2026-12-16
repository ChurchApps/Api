import { directory } from "./service.mjs";
import { createServer } from "node:https";
import { readFileSync, rmSync, statSync, statfsSync, writeFileSync } from "node:fs";
import { DatabaseSync, backup } from "node:sqlite";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { registerLanguage } from "../../tools/shared-trial/language.mjs";
import assert from "node:assert/strict";
process.umask(0o077);
const bucket = process.env.BUCKET;
const production = bucket === "api-prod-directory-428019619026-us-east-2";
const prefix = production ? process.env.DIRECTORY_PREFIX : "demo";
if (production) assert(prefix === "production" || /^bootstrap\/[a-f0-9]{32}\/test$/.test(prefix));
else assert(/^api-demo-church-rolling-\d{12}-us-east-2$/.test(bucket));
assert.equal(process.cwd(), "/var/lib/directory");
const dbPath = "/var/lib/directory/shared.sqlite";
const versePath = "/var/lib/directory/verses.sqlite";
const service = directory(dbPath, {
  verses: production ? versePath : undefined,
  log: (event) => console.warn(JSON.stringify(event)),
});
const tls = (file) => readFileSync("/opt/directory/" + file);
function source(name, file) {
  const read = new DatabaseSync(file, { readOnly: true });
  registerLanguage(read);
  const version = () => read.prepare("PRAGMA data_version").get().data_version;
  const stamp = name === "shared" ? "weekly.time" : name + ".weekly.time";
  let weekly = 0;
  try {
    weekly = Number(readFileSync(stamp, "utf8")) || 0;
  } catch {}
  return { name, file, read, version, stamp, weekly, saved: -1, latest: 0 };
}
const sources = [source("shared", dbPath)];
if (production) sources.push(source("verses", versePath));
let saved = -1,
  running;
async function snapshot(src) {
  const seq = src.version();
  const rotate = Date.now() - src.weekly >= 7 * 86400000;
  if (!rotate && seq === src.saved) return;
  const tmp = src.name + ".snapshot.tmp";
  rmSync(tmp, { force: true });
  try {
    await backup(src.read, tmp, { rate: 1024 });
    // A multi-gigabyte integrity scan must not block sign-ins during a checkpoint.
    if (production) {
      await promisify(execFile)(
        process.execPath,
        ["--input-type=module", "-e", `
          import {DatabaseSync} from 'node:sqlite';
          import {registerLanguage} from '/opt/directory/tools/shared-trial/language.mjs';
          import assert from 'node:assert/strict';
          const db = new DatabaseSync(process.argv[1],{readOnly:true});
          registerLanguage(db);
          assert.equal(db.prepare("PRAGMA quick_check").get().quick_check,"ok");
          db.close();`, tmp],
        { timeout: 240000 },
      );
    } else {
      const verify = new DatabaseSync(tmp, { readOnly: true });
      try {
        registerLanguage(verify);
        assert.equal(verify.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
      } finally {
        verify.close();
      }
    }
    for (const slot of ["", ...(rotate ? ["weekly/"] : [])]) {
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
          prefix + "/" + slot + src.name + ".sqlite",
          "--body",
          tmp,
          "--server-side-encryption",
          "AES256",
          "--checksum-algorithm",
          "SHA256",
          "--no-cli-pager",
        ],
        { timeout: 240000 },
      );
    }
    src.latest = Date.now();
    src.saved = seq;
    if (rotate) {
      src.weekly = src.latest;
      writeFileSync(src.stamp, String(src.weekly), { flush: true });
    }
  } finally {
    rmSync(tmp, { force: true });
  }
}
async function checkpoint() {
  const seq = service.writes;
  for (const src of sources) await snapshot(src);
  saved = seq;
}
function save() {
  return (running ??= checkpoint().finally(() => {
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
      if (production && input.op === "checkpoint") {
        void save().catch(() => console.error("Requested checkpoint failed"));
        input.op = "health";
      }
      const reply = await service.execute(input);
      if (production && input.op === "health") {
        const fs = statfsSync(dbPath);
        Object.assign(reply, {
          free: fs.bavail * fs.bsize,
          total: fs.blocks * fs.bsize,
          live: prefix === "production",
          versionedBackupWorker: 2,
          seed: process.env.SEED_HASH,
        });
      }
      if (input.op === "health")
        Object.assign(reply, {
          latest: Math.min(...sources.map((s) => s.latest)),
          weekly: Math.min(...sources.map((s) => s.weekly)),
          clean: !running && sources.every((s) => s.version() === s.saved),
          saved,
          bytes: statSync(dbPath).size,
          verseBytes: production ? statSync(versePath).size : 0,
        });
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
