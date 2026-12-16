import { createServer } from "node:https";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync, backup } from "node:sqlite";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import assert from "node:assert/strict";

export function source(name, file, configure = () => {}) {
  assert(/^[a-z][a-z0-9_]*$/.test(name));
  const read = new DatabaseSync(file, { readOnly: true });
  configure(read);
  const version = () => read.prepare("PRAGMA data_version").get().data_version;
  const stamp = name === "shared" ? "weekly.time" : name + ".weekly.time";
  let weekly = 0;
  try {
    weekly = Number(readFileSync(stamp, "utf8")) || 0;
  } catch {}
  return { name, file, read, version, stamp, weekly, saved: -1, latest: 0 };
}

export async function putObject(bucket, key, tmp) {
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
    { timeout: 240000 }
  );
}

export function checkpoints({ sources, service, bucket, prefix, verify, upload = putObject }) {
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
      await verify(tmp);
      for (const slot of ["", ...(rotate ? ["weekly/"] : [])]) {
        await upload(bucket, prefix + "/" + slot + src.name + ".sqlite", tmp);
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
  return {
    save,
    status: () => ({
      latest: Math.min(...sources.map((s) => s.latest)),
      weekly: Math.min(...sources.map((s) => s.weekly)),
      clean: !running && sources.every((s) => s.version() === s.saved),
      saved,
    }),
  };
}

export function secureServer(tls, execute) {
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
        const reply = await execute(input);
        const body = JSON.stringify(reply);
        assert(Buffer.byteLength(body) < 5500000);
        res.setHeader("Cache-Control", "no-store");
        res.end(body);
      } catch {
        res.writeHead(400).end();
      }
    }
  );
  server.requestTimeout = 10000;
  return server;
}
