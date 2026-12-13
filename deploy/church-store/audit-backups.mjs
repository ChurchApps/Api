// Verify demo recovery material from a separate host. Never log tenant rows.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createConnection } from "mysql2/promise";
import { S3Client, GetObjectCommand, ListObjectsV2Command, PutObjectCommand } from "@aws-sdk/client-s3";
import lifecycle from "./lifecycle.cjs";

assert.equal(process.env.GITHUB_ACTIONS, "true");
assert.equal(process.env.GITHUB_REF, "refs/heads/main");
assert.equal(process.env.AWS_REGION, "us-east-2");
const Bucket = process.env.STORE_S3_BUCKET;
assert.match(Bucket || "", /^api-demo-church-backups-[a-z0-9-]+$/);
const s3 = new S3Client({ region: "us-east-2" });
const temp = mkdtempSync(join(tmpdir(), "demo-dr-"));
const digest = (data) => createHash("sha256").update(data).digest("base64");
const aws = (...args) => execFileSync("aws", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
async function routing() {
  const url = aws(
    "ssm",
    "get-parameter",
    "--name",
    "/demo/membershipApi/connectionString",
    "--with-decryption",
    "--query",
    "Parameter.Value",
    "--output",
    "text",
  );
  const db = await createConnection(url);
  try {
    await db.query("START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY");
    const [assignments] = await db.query(
      "SELECT s.churchId, s.engine, unix_timestamp(s.assignedAt) * 1000 as since, c.archivedDate is null as active FROM demoChurchStorage s JOIN churches c ON c.id=s.churchId ORDER BY s.churchId",
    );
    const [owners] = await db.query("SELECT kind, resourceId, churchId FROM demoPublicOwners ORDER BY kind,resourceId");
    const [routes] = await db.query(
      "SELECT kind, routeKey, churchId, entityId FROM demoOwnedRoutes ORDER BY kind,routeKey",
    );
    await db.commit();
    return { assignments, owners, routes };
  } finally {
    await db.end();
  }
}
async function run() {
  const directory = await routing();
  const Body = Buffer.from(JSON.stringify(directory));
  const Key = "routing/" + new Date().toISOString() + "-" + process.env.GITHUB_RUN_ID + ".json";
  const saved = await s3.send(
    new PutObjectCommand({
      Bucket,
      Key,
      Body,
      IfNoneMatch: "*",
      ChecksumSHA256: digest(Body),
      ServerSideEncryption: "AES256",
    }),
  );
  assert.equal(saved.ChecksumSHA256, digest(Body));
  const restored = await s3.send(new GetObjectCommand({ Bucket, Key, ChecksumMode: "ENABLED" }));
  assert.equal(digest(await restored.Body.transformToByteArray()), digest(Body));
  console.log(
    "Verified routing snapshot with %d assignments and %d public owners",
    directory.assignments.length,
    directory.owners.length,
  );
  const latest = new Map();
  let ContinuationToken;
  do {
    const page = await s3.send(new ListObjectsV2Command({ Bucket, Prefix: "churches/", ContinuationToken }));
    for (const item of page.Contents || []) {
      const id = /^churches\/([a-zA-Z0-9_-]{11})\/[^/]+-periodic-[^/]+\.sqlite$/.exec(item.Key)?.[1];
      if (id && !(latest.get(id)?.LastModified >= item.LastModified)) latest.set(id, item);
    }
    ContinuationToken = page.NextContinuationToken;
  } while (ContinuationToken);
  // A manual audit also proves that the next worker can open every active
  // recovery copy. Never alter the downloaded snapshot or a deployed file.
  let desired;
  let upgraded = 0;
  if (process.env.GITHUB_EVENT_NAME === "workflow_dispatch") {
    const path = join(temp, "layout.json");
    execFileSync(process.execPath, ["--import", "tsx", "tools/church-store/demo-layout.ts", path], { stdio: "pipe" });
    desired = lifecycle.configuredLayout(path);
  }
  let verified = 0,
    waiting = 0,
    failed = 0;
  for (const row of directory.assignments.filter((r) => r.active)) {
    const item = latest.get(row.churchId);
    if (!item && Number(row.since) > Date.now() - 90 * 60 * 1000) {
      waiting++;
      continue;
    }
    if (!item || item.LastModified.getTime() < Date.now() - 8 * 86400000) {
      failed++;
      continue;
    }
    const result = await s3.send(new GetObjectCommand({ Bucket, Key: item.Key, ChecksumMode: "ENABLED" }));
    assert.equal(result.ServerSideEncryption, "AES256");
    const bytes = await result.Body.transformToByteArray();
    assert.equal(digest(bytes), result.ChecksumSHA256);
    const file = join(temp, "recovery.sqlite");
    writeFileSync(file, bytes, { flag: "wx", mode: 0o600 });
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      db.exec("PRAGMA trusted_schema=OFF");
      const original = lifecycle.verify(db, row.churchId);
      if (desired) {
        const root = mkdtempSync(join(temp, "restored-"));
        await lifecycle.restore(root, join(root, "backups"), desired, row.churchId, file);
        const copy = new DatabaseSync(join(root, row.churchId + ".sqlite"), { readOnly: true });
        try {
          const current = lifecycle.verify(copy, row.churchId);
          assert(!current.legacy && current.version === lifecycle.schemaMigrations.length);
          assert.equal(lifecycle.planUpgrade(row.churchId, current.layout, desired), null);
          if (original.legacy || original.version !== current.version) upgraded++;
        } finally {
          copy.close();
        }
      }
      verified++;
    } finally {
      db.close();
      rmSync(file);
    }
  }
  console.log(
    "Active demo SQLite backups verified %d, within first 90 minutes %d, missing or stale %d",
    verified,
    waiting,
    failed,
  );
  if (desired)
    console.log(
      "Verified isolated restores at schema version %d for %d churches, %d with older version metadata",
      lifecycle.schemaMigrations.length,
      verified,
      upgraded,
    );
  assert.equal(failed, 0, "Missing or stale demo church backups");
}
try {
  await run();
} catch (error) {
  console.error("Demo recovery audit failed", error.name, error.code || "");
  process.exitCode = 1;
} finally {
  rmSync(temp, { recursive: true, force: true });
}
