// Weekly proof that production backups can be restored. Runs as its own function: its role reads the backup buckets and
// nothing else, the copies live on its private disk, and each is deleted before the next one is fetched.
// Returns counts and times only. Never log a church's ID or a stored value.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createWriteStream, existsSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";

const require = createRequire(import.meta.url);
// Beside this file in the deployed zip, in their own folders in the repository.
const bundled = existsSync(new URL("./lifecycle.cjs", import.meta.url));
const lifecycle = require(bundled ? "./lifecycle.cjs" : "../church-store/lifecycle.cjs");
const { registerLanguage } = await import(bundled ? "./language.mjs" : "../../tools/shared-trial/language.mjs");

const slots = ["churches", "weekly", "biweekly"];
// These messages name tables at most. Any other message could hold a stored value, so only its kind is passed on.
const reason = (err) => (/^(?:Unexpected database schema|Church mismatch|Database integrity check failed|Unexpected database objects|Backup checksum mismatch|Backup is not encrypted)(?:: [A-Za-z0-9_]+)?$/.test(err.message) ? err.message : err.name || "Error");

async function download(s3, Bucket, Key, file, zipped) {
  const { GetObjectCommand } = require("@aws-sdk/client-s3");
  const copy = await s3.send(new GetObjectCommand({ Bucket, Key, ChecksumMode: "ENABLED" }));
  if (!["AES256", "aws:kms"].includes(copy.ServerSideEncryption)) throw Error("Backup is not encrypted");
  const digest = createHash("sha256");
  await pipeline(copy.Body, async function* (chunks) {
    for await (const chunk of chunks) {
      digest.update(chunk);
      yield chunk;
    }
  }, ...(zipped ? [createGunzip()] : []), createWriteStream(file, { flags: "wx", mode: 0o600 }));
  if (digest.digest("base64") !== copy.ChecksumSHA256) throw Error("Backup checksum mismatch");
  return copy.LastModified;
}

/** Opens a restored church file the way a worker would before serving it. */
export function inspect(file, church) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const { layout, physicalVersion } = lifecycle.verify(db, church);
    const table = (module, name) => lifecycle.quote(lifecycle.physical(module, name, physicalVersion));
    const counts = {};
    for (const { module, name } of layout) counts[module + "." + name] = db.prepare("SELECT COUNT(*) n FROM " + table(module, name)).get().n;
    const lastChange = db.prepare("SELECT MAX(created) at FROM " + table("membership", "auditLogs")).get().at;
    return { counts, lastChange };
  } finally {
    db.close();
  }
}

async function list(s3, Bucket) {
  const { paginateListObjectsV2 } = require("@aws-sdk/client-s3");
  const sizes = new Map();
  for await (const page of paginateListObjectsV2({ client: s3 }, { Bucket, Prefix: "production/churches/" })) {
    for (const { Key, Size } of page.Contents ?? []) {
      const church = Key.slice("production/churches/".length).replace(/\.sqlite$/, "");
      if (lifecycle.idPattern.test(church)) sizes.set(church, Size);
    }
  }
  return sizes;
}

async function exists(s3, Bucket, Key) {
  const { ListObjectsV2Command } = require("@aws-sdk/client-s3");
  const { Contents = [] } = await s3.send(new ListObjectsV2Command({ Bucket, Prefix: Key }));
  return Contents.some((item) => item.Key === Key);
}

/** One large, one small, one new and one random church, all different when there are enough. */
export function pick(sizes, newest, random = Math.random) {
  const picked = new Map();
  const add = (kind, churches) => {
    const church = churches.find((id) => !picked.has(id));
    if (church) picked.set(church, kind);
  };
  const bySize = [...sizes.keys()].sort((a, b) => sizes.get(b) - sizes.get(a));
  add("new", newest.filter((id) => sizes.has(id)));
  add("large", bySize);
  add("small", bySize.toReversed());
  const rest = bySize.filter((id) => !picked.has(id));
  add("random", rest.length ? [rest[Math.floor(random() * rest.length)]] : []);
  return picked;
}

/**
 * event: { churches: every church that should have a backup, newest: the latest sign-ups, newest first }
 * Without an event, as right after installing, it picks among all the backups there are.
 */
export async function restoreTest(event, { s3, bucket, directoryBucket, random }) {
  const started = Date.now();
  const stored = await list(s3, bucket);
  const { churches: expected = [...stored.keys()], newest = [] } = event ?? {};
  assert(Array.isArray(expected) && expected.length && Array.isArray(newest));
  const sizes = new Map(expected.filter((id) => stored.has(id)).map((id) => [id, stored.get(id)]));
  const temp = mkdtempSync(join(tmpdir(), "restore-test-"));
  const attempt = async (action) => {
    const file = join(temp, "copy.sqlite");
    try {
      return { ok: true, ...await action(file) };
    } catch (err) {
      return { ok: false, reason: reason(err) };
    } finally {
      for (const suffix of ["", "-wal", "-shm", "-journal"]) rmSync(file + suffix, { force: true });
    }
  };
  try {
    const churches = [];
    for (const [church, kind] of pick(sizes, newest, random)) {
      const copies = {};
      for (const slot of slots) {
        const key = `production/${slot}/${church}.sqlite`;
        copies[slot] = await attempt(async (file) => {
          // The older two copies appear at a church's first weekly rotations. Look first: S3 may answer a read of a
          // missing file with "access denied".
          if (slot !== "churches" && !await exists(s3, bucket, key)) return { none: true };
          const savedAt = await download(s3, bucket, key, file, true);
          return { savedAt: savedAt.toISOString(), ...inspect(file, church) };
        });
      }
      churches.push({ church, kind, copies });
    }
    // Logins, church names and which church lives where. Without it no church file can be found.
    const directory = await attempt(async (file) => {
      const savedAt = await download(s3, directoryBucket, "production/shared.sqlite", file, false);
      const db = new DatabaseSync(file, { readOnly: true });
      try {
        // Its indexes use the directory worker's own functions, so the check needs them too.
        registerLanguage(db);
        const checks = db.prepare("PRAGMA integrity_check").all();
        if (checks.length !== 1 || checks[0].integrity_check !== "ok") throw Error("Database integrity check failed");
        const count = (name) => db.prepare("SELECT COUNT(*) n FROM " + name).get().n;
        return { savedAt: savedAt.toISOString(), counts: { churches: count("churches"), users: count("users") } };
      } finally {
        db.close();
      }
    });
    return { churches, directory, withoutBackup: expected.filter((id) => !stored.has(id)), seconds: Math.round((Date.now() - started) / 1000) };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

export async function handler(event) {
  const { S3Client } = require("@aws-sdk/client-s3");
  const result = await restoreTest(event, { s3: new S3Client({}), bucket: process.env.BUCKET, directoryBucket: process.env.DIRECTORY_BUCKET });
  console.log("Restored %d churches in %d seconds, all opened: %s", result.churches.length, result.seconds,
    result.directory.ok && result.churches.every(({ copies }) => Object.values(copies).every((copy) => copy.ok)));
  return result;
}
