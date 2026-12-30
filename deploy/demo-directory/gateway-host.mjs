import { createServer } from "node:https";
import { closeSync, fsyncSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  const movedStamp = name === "shared" ? "biweekly.time" : name + ".biweekly.time";
  const time = (path) => {
    try {
      return Number(readFileSync(path, "utf8")) || 0;
    } catch {
      return 0;
    }
  };
  return { name, file, read, version, stamp, weekly: time(stamp), movedStamp, moved: time(movedStamp), saved: -1, latest: 0 };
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

// Copy inside S3 so the old bytes move unchanged. The ETag stops a late or
// retried request from picking up a newer object under the same key.
export async function copyObject(bucket, from, to, run = promisify(execFile)) {
  const s3api = async (operation, ...args) => {
    const { stdout } = await run(
      "/usr/bin/aws",
      ["s3api", operation, "--region", "us-east-2", "--bucket", bucket, ...args,
        "--cli-read-timeout", "230", "--output", "json", "--no-cli-pager"],
      { timeout: 240000 }
    );
    return JSON.parse(stdout);
  };
  const original = await s3api("head-object", "--key", from, "--checksum-mode", "ENABLED");
  assert(original.ETag && original.ChecksumSHA256, "Weekly backup has no checksum to confirm");
  const copy = await s3api(
    "copy-object", "--key", to, "--copy-source", bucket + "/" + from,
    "--copy-source-if-match", original.ETag, "--metadata-directive", "COPY",
    "--checksum-algorithm", "SHA256", "--server-side-encryption", "AES256"
  );
  assert.equal(copy.CopyObjectResult?.ChecksumSHA256, original.ChecksumSHA256);
}

export function checkpoints({ sources, service, bucket, prefix, verify, upload = putObject, copy = copyObject }) {
  let saved = -1,
    running;
  // Move the old weekly object to the two-week slot before it is replaced. The
  // stamp records which weekly upload was moved, so a retry after a failed
  // weekly upload or stamp write can't copy the replacement over it.
  async function moveWeekly(src, key) {
    if (!src.weekly || src.moved >= src.weekly) return true;
    try {
      await copy(bucket, key("weekly/"), key("biweekly/"));
      writeFileSync(src.movedStamp, String(src.weekly), { flush: true });
      const dir = openSync(".", "r");
      try {
        fsyncSync(dir);
      } finally {
        closeSync(dir);
      }
      src.moved = src.weekly;
      return true;
    } catch (error) {
      // Never fatal: startup waits for a checkpoint. Keep the old weekly copy.
      const code = /An error occurred \(([A-Za-z0-9]+)\)/.exec(error.message)?.[1] ?? error.code ?? "unconfirmed";
      console.error("Two-week copy failed for " + src.name + " (" + code + "). Weekly copy left in place.");
      return false;
    }
  }
  async function snapshot(src) {
    const seq = src.version();
    const rotate = Date.now() - src.weekly >= 7 * 86400000;
    if (!rotate && seq === src.saved) return;
    const tmp = src.name + ".snapshot.tmp";
    rmSync(tmp, { force: true });
    try {
      // A commit on any other connection restarts a backup from its first page. Under steady writes that
      // copies the file several times over and starves the live database's disk. Hold one read snapshot.
      src.read.exec("BEGIN");
      try {
        src.read.prepare("SELECT count(*) FROM sqlite_schema").get();
        await backup(src.read, tmp, { rate: 1024 });
      } finally {
        src.read.exec("ROLLBACK");
      }
      await verify(tmp);
      const key = (slot) => prefix + "/" + slot + src.name + ".sqlite";
      await upload(bucket, key(""), tmp);
      const replace = rotate && (await moveWeekly(src, key));
      if (replace) await upload(bucket, key("weekly/"), tmp);
      src.latest = Date.now();
      src.saved = seq;
      if (replace) {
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
