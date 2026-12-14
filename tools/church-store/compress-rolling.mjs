// One-time conversion of the two replaceable S3 backups. Never imported by a worker.
// Run on the deployment runner with Node 24, using the rolling stack's Bucket output.
// node tools/church-store/compress-rolling.mjs <demo|production> <bucket> check
// After all writers for that stage emit gzip, repeat with apply. Run the stage's
// restore audits immediately afterward. A concurrent write stops conversion.
// Recheck and retry without replacing previously converted weekly copies.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { gzipSync, gunzipSync } from "node:zlib";
import {
  S3Client, GetBucketVersioningCommand, GetObjectCommand, PutObjectCommand, ListObjectsV2Command,
} from "@aws-sdk/client-s3";
import lifecycle from "../../deploy/church-store/lifecycle.cjs";

const digest = (bytes) => createHash("sha256").update(bytes).digest("base64");

function validate(raw, church) {
  const db = new DatabaseSync(":memory:");
  try {
    db.deserialize(raw);
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON");
    const meta = lifecycle.readManifest(db, church);
    lifecycle.verify(db, church, meta.legacy ? lifecycle.schemaMigrations.slice(0, 1) : lifecycle.schemaMigrations);
  } finally {
    db.close();
  }
}

export async function convertRolling(s3, Bucket, stage, apply = false) {
  assert(["production", "demo"].includes(stage));
  if (stage === "production") assert.equal(Bucket, "api-prod-church-rolling-428019619026-us-east-2");
  else assert.match(Bucket, /^api-demo-church-rolling-[0-9]{12}-us-east-2$/);
  const versioning = await s3.send(new GetBucketVersioningCommand({ Bucket }));
  assert.equal(versioning.Status, undefined, "Expected an unversioned rolling bucket");

  async function inventory() {
    const files = new Map();
    let token;
    do {
      const page = await s3.send(new ListObjectsV2Command({ Bucket, Prefix: stage + "/", ContinuationToken: token }));
      for (const { Key, ETag, Size } of page.Contents ?? []) {
        const match = /^(demo|production)\/(churches|weekly)\/([a-zA-Z0-9_-]{11})\.sqlite$/.exec(Key);
        assert(match && match[1] === stage && Size > 0 && ETag && !files.has(Key), "Unexpected rolling inventory");
        files.set(Key, { church: match[3], ETag });
      }
      token = page.NextContinuationToken;
      assert(!page.IsTruncated || token);
    } while (token);
    const churches = new Set([...files.values()].map((item) => item.church));
    assert(churches.size && files.size === 2 * churches.size, "Incomplete backup pairs");
    return files;
  }

  async function read(Key, { church, ETag }) {
    const obj = await s3.send(new GetObjectCommand({ Bucket, Key, IfMatch: ETag, ChecksumMode: "ENABLED" }));
    const bytes = Buffer.from(await obj.Body.transformToByteArray());
    assert(obj.ETag === ETag && obj.ServerSideEncryption === "AES256" && !obj.VersionId && !obj.ContentEncoding);
    assert(obj.ContentLength === bytes.length && obj.ChecksumSHA256 === digest(bytes), "Invalid object checksum");
    const packed = obj.ContentType === "application/gzip";
    const raw = packed ? gunzipSync(bytes) : bytes;
    validate(raw, church);
    return { raw, packed, size: bytes.length };
  }

  const files = await inventory();
  const pending = [];
  let originalBytes = 0, gzipBytes = 0;
  for (const [Key, source] of files) {
    const { raw, packed, size } = await read(Key, source);
    originalBytes += raw.length;
    gzipBytes += packed ? size : gzipSync(raw).length;
    if (!packed) pending.push(Key);
  }
  const summary = { churches: files.size / 2, objects: files.size, originalBytes, gzipBytes, pending: pending.length };
  if (!apply) return summary;

  for (const Key of pending) {
    const source = files.get(Key);
    const { raw, packed } = await read(Key, source);
    assert(!packed);
    const Body = gzipSync(raw);
    assert(gunzipSync(Body).equals(raw), "Local gzip verification failed");
    const ChecksumSHA256 = digest(Body);
    const put = await s3.send(new PutObjectCommand({
      Bucket, Key, Body, IfMatch: source.ETag, ChecksumSHA256, ServerSideEncryption: "AES256",
      ContentType: "application/gzip", ContentDisposition: "attachment; filename=" + source.church + ".sqlite.gz",
    }));
    assert(put.ETag && put.ChecksumSHA256 === ChecksumSHA256 && !put.VersionId, "Unverified upload");
    const copy = await read(Key, { church: source.church, ETag: put.ETag });
    assert(copy.packed && copy.raw.equals(raw), "Backup content changed");
  }
  const final = await inventory();
  for (const key of files.keys()) assert(final.has(key), "Backup disappeared during conversion");
  for (const [key, source] of final) assert((await read(key, source)).packed, "Raw backup still present");
  return { ...summary, pending: 0, converted: pending.length, verified: final.size };
}

if (import.meta.main) {
  const [stage, bucket, action] = process.argv.slice(2);
  assert(["check", "apply"].includes(action));
  const s3 = new S3Client({ region: "us-east-2", maxAttempts: 1 });
  try {
    console.log(await convertRolling(s3, bucket, stage, action === "apply"));
  } catch (error) {
    // Give the failing step without exposing tenant data, identifiers or S3 responses.
    const line = /compress-rolling[.]mjs:(\d+)/.exec(error.stack)?.[1];
    console.error("Backup conversion stopped at line", line, error.name, error.$metadata?.httpStatusCode ?? "");
    process.exitCode = 1;
  }
}
