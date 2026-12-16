// Verify demo recovery material from a separate host. Never log tenant rows.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createConnection } from "mysql2/promise";
import { S3Client, GetObjectCommand, PutObjectCommand, paginateListObjectsV2 } from "@aws-sdk/client-s3";
import { restoreDirectory } from "../demo-directory/recovery.mjs";
import lifecycle from "./lifecycle.cjs";
import { unpackRolling } from "./s3-backup.cjs";

assert.equal(process.env.GITHUB_ACTIONS, "true");
assert.equal(process.env.GITHUB_REF, "refs/heads/main");
assert.equal(process.env.AWS_REGION, "us-east-2");
const Bucket = process.env.STORE_S3_BUCKET;
const rollingBucket = process.env.STORE_ROLLING_BUCKET;
assert.match(Bucket || "", /^api-demo-church-backups-[a-z0-9-]+$/);
assert.match(rollingBucket || "", /^api-demo-church-rolling-[0-9]{12}-us-east-2$/);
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
async function saveRouting(directory) {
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
}

async function getRecoveryCopy(church, prefix) {
  assert.match(church, lifecycle.idPattern);
  try {
    return await s3.send(new GetObjectCommand({
      Bucket: rollingBucket,
      Key: `demo/${prefix}/${church}.sqlite`,
      ChecksumMode: "ENABLED",
    }));
  } catch (err) {
    if (err.name !== "NoSuchKey") throw err;
    return null;
  }
}

async function verifyRecoveryCopy(result, church, desired) {
  assert.equal(result.ServerSideEncryption, "AES256");
  assert.equal(result.VersionId, undefined);
  const bytes = await result.Body.transformToByteArray();
  const work = mkdtempSync(join(temp, "recovery-"));
  try {
    const file = join(work, "recovery.sqlite");
    await unpackRolling(file, bytes, result.ChecksumSHA256);
    const db = new DatabaseSync(file, { readOnly: true });
    let steps, original;
    try {
      const meta = lifecycle.readManifest(db, church);
      // Demo still uses v1, including fixtures that predate the history table.
      steps = meta.legacy || meta.version === 1 ? lifecycle.schemaMigrations.slice(0, 1) : lifecycle.schemaMigrations;
      original = lifecycle.verify(db, church, steps);
    } finally {
      db.close();
    }
    if (!desired) return false;
    if (church === "CHU00000001") {
      for (const [label, current, next] of [["restore", original.layout, desired], ["create", desired, original.layout]]) {
        try {
          const diff = lifecycle.planUpgrade(church, current, next);
          console.log("Reference layout", label, "changes", diff?.alterations.length ?? 0, "additions", diff?.additions.length ?? 0);
        } catch (err) {
          console.log("Reference layout", label, problem(err));
        }
      }
    }
    const root = mkdtempSync(join(work, "restored-"));
    const archived = steps.length === 1;
    await lifecycle.restore(root, join(root, "backups"), archived ? original.layout : desired, church, file, steps);
    const copy = new DatabaseSync(join(root, church + ".sqlite"), { readOnly: true });
    try {
      const current = lifecycle.verify(copy, church);
      assert(!current.legacy && current.version === steps.length);
      if (archived) assert.deepEqual(current.layout, original.layout);
      else assert.equal(lifecycle.planUpgrade(church, current.layout, desired), null);
      return archived;
    } finally {
      copy.close();
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// A manual audit verifies every file, including inactive churches and
// retained test fixtures. Never register, reopen or remove an unassigned file.
async function inventory(assignments) {
  const assigned = new Map(assignments.map(row => [row.churchId, row]));
  const ids = new Set();
  for await (const page of paginateListObjectsV2({ client: s3 }, { Bucket: rollingBucket, Prefix: "demo/" })) {
    for (const item of page.Contents ?? []) {
      if (process.env.DEMO_DIRECTORY_ACTIVE === "1" && ["demo/shared.sqlite", "demo/weekly/shared.sqlite"].includes(item.Key)) continue;
      const match = /^demo\/(?:churches|weekly)\/([a-zA-Z0-9_-]{11})\.sqlite$/.exec(item.Key);
      assert(match && item.Size > 0, "Unexpected demo backup key or size");
      ids.add(match[1]);
    }
  }
  const additional = [...ids].filter(id => !assigned.get(id)?.active);
  const inactive = additional.filter(id => assigned.has(id)).length;
  console.log("Demo inventory covers %d IDs, including %d inactive and %d outside the directory", ids.size, inactive, additional.length - inactive);
  return additional.map(churchId => assigned.get(churchId) ?? { churchId, since: 0 });
}

// Show only schema identifiers and implementation locations, never stored values.
function problem(err) {
  const reason = /^(?:Column removed or changed|Table removed or renamed|Index removed or changed|Column requires an explicit migration|Unexpected database schema): [A-Za-z0-9_.]+$/.test(err.message)
    ? err.message : err.name;
  return reason + " at " + (err.stack?.match(/(?:audit-backups|lifecycle|s3-backup)\.[cm]js:\d+/)?.[0] ?? "restore");
}

async function run() {
  let directory;
  if (process.env.DEMO_DIRECTORY_ACTIVE === "1") {
    for (const Key of ["demo/shared.sqlite", "demo/weekly/shared.sqlite"]) {
      const result = await s3.send(new GetObjectCommand({Bucket: rollingBucket, Key, ChecksumMode: "ENABLED"}));
      const copy = await restoreDirectory(result, temp);
      console.log("Restored %s from %s with %d assignments and %d active identity links", Key, result.LastModified.toISOString(), copy.assignments.length, copy.links);
      if (Key === "demo/shared.sqlite") directory = copy;
    }
  } else {
    directory = await routing();
    await saveRouting(directory);
  }
  // A manual audit also proves that the next worker can open every stored
  // recovery copy. Never alter the downloaded snapshot or a deployed file.
  let desired;
  if (process.env.GITHUB_EVENT_NAME === "workflow_dispatch") {
    if (directory.layout) desired = directory.layout;
    else {
      const path = join(temp, "layout.json");
      execFileSync(process.execPath, ["--import", "tsx", "tools/church-store/demo-layout.ts", path], { stdio: "pipe" });
      desired = lifecycle.configuredLayout(path);
    }
  }
  const active = directory.assignments.filter((row) => row.active);
  const additional = desired ? await inventory(directory.assignments) : [];
  const graceStart = Date.now() - 90 * 60 * 1000;
  let failed = 0;
  for (const [label, prefix] of [["current", "churches"], ["weekly", "weekly"]]) {
    let verified = 0;
    let activeVerified = 0;
    let waiting = 0;
    let missing = 0;
    const failures = new Map();
    let archived = 0;
    // S3 timestamps can stay old when a church's database has not changed.
    for (const { churchId, since, active: isActive } of [...active, ...additional]) {
      const result = await getRecoveryCopy(churchId, prefix);
      if (!result) {
        if (Number(since) > graceStart) waiting++;
        else missing++;
        continue;
      }
      try {
        if (await verifyRecoveryCopy(result, churchId, desired)) archived++;
      } catch (err) {
        const reason = (isActive ? "active " : "other ") + problem(err);
        failures.set(reason, (failures.get(reason) ?? 0) + 1);
        failed++;
        continue;
      }
      verified++;
      if (isActive) activeVerified++;
    }
    failed += missing;
    for (const [reason, count] of failures) console.error(label, count, reason);
    console.log(
      "Demo %s backups verified %d (%d active), within first 90 minutes %d, missing %d",
      label,
      verified,
      activeVerified,
      waiting,
      missing,
    );
    if (desired)
      console.log("Verified isolated %s restores for %d files, %d on the archived baseline", label, verified, archived);
  }
  assert.equal(failed, 0, "Missing or incompatible demo church backups");
}
try {
  await run();
} catch (error) {
  console.error("Demo recovery audit failed", error.name, error.code || "");
  process.exitCode = 1;
} finally {
  rmSync(temp, { recursive: true, force: true });
}
