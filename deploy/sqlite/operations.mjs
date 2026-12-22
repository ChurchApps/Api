// The runner prints only aggregate counts. Keep request payloads, raw receipts,
// signed envelopes and function configuration off the console.
import { coverage } from "./coverage.mjs";
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { storageEnvelope, storageRelay } from "../../src/shared/infrastructure/demo/storageSigning.ts";
import assert from "node:assert/strict";
import { join } from "node:path";
import { Kysely, MysqlDialect } from "kysely";
import { createDemoDirectoryPool } from "../../src/shared/infrastructure/demo/DemoDirectoryPool.ts";
import { demoTenantLayout } from "../../src/shared/infrastructure/demo/demoTenantLayout.ts";
import { ChurchStore } from "../../src/shared/infrastructure/demo/ChurchStore.ts";
import { archiveIdleChurches, eligibleForArchive } from "../../src/shared/infrastructure/demo/churchArchive.ts";
import lifecycle from "../church-store/lifecycle.cjs";
import { sql } from "kysely";

const { STAGE: stage, OPERATION: operation, AWS_REGION, GITHUB_REF, GITHUB_REPOSITORY, RUNNER_TEMP } = process.env;
assert(AWS_REGION === "us-east-2" && GITHUB_REPOSITORY === "ChurchApps/Api" && GITHUB_REF === "refs/heads/main");
assert(["demo", "Prod"].includes(stage));
process.umask(0o077);
const dir = mkdtempSync(join(RUNNER_TEMP, "storage-"));
const prod = stage === "Prod";
const api = "api-" + stage;
const aws = (...args) => {
  try {
    return JSON.parse(execFileSync("aws", [...args, "--output", "json"], {
      stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", maxBuffer: 32 * 1024 ** 2,
    }));
  } catch { throw Error("Failed AWS operation " + args.slice(0, 2).join(" ")); }
};
try {
  const cfg = aws("lambda", "get-function-configuration", "--function-name", api + "-web");
  const env = cfg.Environment.Variables;
  assert(env.STAGE === stage && env[prod ? "PROD_DIRECTORY_SQLITE" : "DEMO_DIRECTORY_SQLITE"] === "1");
  assert(!Object.keys(env).some(k => k.endsWith("_CONNECTION_STRING")));
  const invoke = (kind, input) => {
    const fn = prod ? storageRelay(kind, kind === "church-store" ? ":lifecycle" : "", env) : api + "-" + kind;
    const payload = prod ? storageEnvelope(kind, input, env) : input;
    const id = randomUUID();
    const file = join(dir, id);
    writeFileSync(file, JSON.stringify(payload));
    const reply = aws("lambda", "invoke", "--function-name", fn, "--payload", "fileb://" + file, file + ".out");
    assert(reply.StatusCode === 200 && !reply.FunctionError, "Failed relay " + kind);
    const result = JSON.parse(readFileSync(file + ".out"));
    assert(result.ok, "Storage operation failed: " + input.op);
    return result;
  };
  const pool = createDemoDirectoryPool(input => invoke("directory", input));
  const db = new Kysely({ dialect: new MysqlDialect({ pool }) });
  const store = new ChurchStore(() => db, input => invoke("church-store", input), { sqliteDirectory: true, layout: [] });
  async function inventory() {
    const stats = (await sql`SELECT
      (SELECT count(*) FROM churches) churches,
      (SELECT count(*) FROM churches c WHERE NOT EXISTS
        (SELECT 1 FROM demoChurchStorage s WHERE s.churchId=c.id AND s.engine='sqlite2')) missingSQLite,
      (SELECT count(*) FROM demoChurchStorage WHERE engine<>'sqlite2' OR engine IS NULL) otherAssignments,
      (SELECT count(*) FROM demoOwnedRoutes WHERE kind='cold') cold,
      (SELECT coalesce(max(cast(entityId as integer)),0) FROM demoOwnedRoutes
        WHERE kind='storagePolicy' AND routeKey='archive180') archiveLimit,
      (SELECT count(*) FROM demoOwnedRoutes WHERE kind='cold' AND length(entityId)=36) pending,
      (SELECT count(*) FROM demoOwnedRoutes WHERE kind='emptyScan') emptyHints,
      (SELECT count(*) FROM demoOwnedRoutes WHERE kind='webpush') webPushRoutes,
      (SELECT count(*) FROM demoChurchStorage s JOIN churches c ON c.id=s.churchId WHERE ${eligibleForArchive}
        AND NOT EXISTS (SELECT 1 FROM demoOwnedRoutes a WHERE a.kind='cold' AND a.routeKey=s.churchId)) eligible`.execute(db)).rows[0];
    assert(Object.values(stats).every(Number.isSafeInteger));
    console.log("Storage totals", stats);
    assert.equal(stats.otherAssignments, 0);
    return stats;
  }
  if (operation === "inventory") {
    const stats = await inventory();
    const prefix = prod ? "production" : "demo";
    const bucket = "api-" + (prod ? "prod" : "demo") + "-church-rolling-428019619026-us-east-2";
    // Read the directory first. A registration during the subsequent listings
    // can appear as an extra key and cannot mask a missing registered church.
    const churches = [];
    for (;;) {
      const after = churches.at(-1)?.id ?? "";
      const { rows } = await sql`SELECT c.id, EXISTS(SELECT 1 FROM demoOwnedRoutes a
        WHERE a.kind='cold' AND a.routeKey=c.id) AS cold FROM churches c
        WHERE c.id > ${after} ORDER BY c.id LIMIT 2000`.execute(db);
      churches.push(...rows);
      if (rows.length < 2000) break;
      assert(rows.at(-1).id !== after, "Directory cursor did not advance");
    }
    assert(churches.length >= stats.churches, "Incomplete church roster");
    const listings = {};
    for (const slot of ["churches", "weekly", "biweekly", "archive"]) {
      listings[slot] = aws("s3api", "list-objects-v2", "--bucket", bucket,
        "--expected-bucket-owner", "428019619026", "--prefix", prefix + "/" + slot + "/");
    }
    const totals = coverage(churches, listings, prefix);
    console.log("Registered backup coverage", JSON.stringify(totals));
    if (prod) assert.equal(totals.missingAll + totals.missingArchive, 0, "Missing production recovery objects");
    // The separate rds-consumers review handles scoped Lambda references,
    // cluster and proxy endpoints without collecting all regional environments.
    const instances = aws("rds", "describe-db-instances", "--query",
      "DBInstances[?Engine=='mysql'||Engine=='mariadb'||Engine=='aurora-mysql'].{DBInstanceIdentifier:DBInstanceIdentifier,DeletionProtection:DeletionProtection}");
    console.log("Regional MySQL-compatible RDS instances", instances.length);
    for (const instance of instances) {
      const end = Math.floor(Date.now() / 60000) * 60000;
      const connections = (start, period) => aws("cloudwatch", "get-metric-statistics", "--namespace", "AWS/RDS",
        "--metric-name", "DatabaseConnections", "--dimensions", "Name=DBInstanceIdentifier,Value=" + instance.DBInstanceIdentifier,
        "--start-time", new Date(start).toISOString(), "--end-time", new Date(end).toISOString(),
        "--period", String(period), "--statistics", "Maximum").Datapoints;
      const weekly = connections(end - 7 * 86400000, 3600);
      console.log("RDS weekly hourly samples", weekly.length, "peak connections",
        weekly.length ? Math.max(...weekly.map(d => d.Maximum)) : "unknown");
      // Hourly buckets can include pre-cutover traffic. Report gaps rather than inferring zero.
      const minutes = connections(end - 3600000, 60).sort((a, b) => Date.parse(a.Timestamp) - Date.parse(b.Timestamp));
      const active = minutes.filter(d => d.Maximum > 0);
      console.log("RDS last 60 complete minutes", {
        samples: minutes.length, latestSample: minutes.at(-1)?.Timestamp ?? "unknown",
        lastConnectionSample: active.at(-1)?.Timestamp ?? "none observed",
        peak: minutes.length ? Math.max(...minutes.map(d => d.Maximum)) : "unknown"
      });
      console.log("RDS deletion protection", !!instance.DeletionProtection);
    }
    assert.equal(stats.missingSQLite, 0);
  }
  if (["canary", "enable", "index-test"].includes(operation)) {
    const worker = input => invoke("church-store", input);
    const health = worker({ op: "health", church: "REGCHECK001" });
    assert(health.archive);
    const indexes = operation === "index-test";
    if (indexes) {
      assert.equal(health.schemaVersion, lifecycle.schemaMigrations.at(-1).version);
      assert.equal(health.indexPhase, process.env.INDEX_PHASE);
      console.log("Verified worker index phase", health.indexPhase);
    }
    // No assignment, directory membership, public URL or real user is created.
    const church = indexes ? "IDX16" + randomBytes(6).toString("base64url").slice(0, 6) : "ARC" + randomBytes(6).toString("base64url");
    const layout = prod ? {} : { layout: demoTenantLayout(JSON.parse((await sql`SELECT body FROM directoryLayouts WHERE version=1`.execute(db)).rows[0].body)) };
    const created = worker({ op: "create", church, ...layout });
    if (indexes) assert.equal(created.schemaVersion, health.indexPhase === "pause" && health.schemaVersion === 3 ? 2 : health.schemaVersion);
    const read = { op: "query", church, module: "membership", sql: "SELECT count(*) AS n FROM people", args: [] };
    assert.equal(worker(read).rows[0].n, 0);
    const token = randomUUID();
    const { digest } = worker({ op: "archive", church, token });
    assert(/^[a-f0-9]{64}$/.test(digest));
    assert.equal(worker(read).rows[0].n, 0);
    worker({ op: "reactivate", church, token, digest });
    assert.equal(worker(read).rows[0].n, 0);
    console.log("Disposable church passed S3 write, download, archive read and promotion checks");
  }
  if (operation === "pause") {
    await sql`DELETE FROM demoOwnedRoutes WHERE kind='storagePolicy' AND routeKey='archive180'`.execute(db);
    console.log("New evictions paused. Selection and restoration remain enabled.");
  }
  if (operation === "enable") {
    await inventory();
    assert(cfg.Role.endsWith("/api-" + stage + "-sqlite-runtime"));
    const limit = prod ? "10" : "2";
    await sql`INSERT INTO demoOwnedRoutes(kind,routeKey,churchId,entityId) VALUES('storagePolicy','archive180','0','1')
      ON CONFLICT(kind,routeKey) DO UPDATE SET entityId='1'`.execute(db);
    try {
      await archiveIdleChurches(store, () => 60000);
      await inventory();
      await sql`UPDATE demoOwnedRoutes SET entityId=${limit} WHERE kind='storagePolicy' AND routeKey='archive180'`.execute(db);
      console.log("Enabled 180-day archiving with maximum churches per half-hour", limit);
    } catch (error) {
      await sql`DELETE FROM demoOwnedRoutes WHERE kind='storagePolicy' AND routeKey='archive180'`.execute(db);
      throw error;
    }
  }
  await db.destroy();
} finally { rmSync(dir, { recursive: true, force: true }); }
