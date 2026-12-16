// The runner prints only aggregate counts. Keep request payloads, raw receipts,
// signed envelopes and function configuration off the console.
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID, createHmac } from "node:crypto";
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import assert from "node:assert/strict";
import { join } from "node:path";
import { Kysely, MysqlDialect } from "kysely";
import { createDemoDirectoryPool } from "../../src/shared/infrastructure/demo/DemoDirectoryPool.ts";
import { demoTenantLayout } from "../../src/shared/infrastructure/demo/demoTenantLayout.ts";
import { ChurchStore } from "../../src/shared/infrastructure/demo/ChurchStore.ts";
import { archiveIdleChurches, eligibleForArchive } from "../../src/shared/infrastructure/demo/churchArchive.ts";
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
    const fn = api + "-" + kind;
    let payload = input;
    if (prod) {
      const key = createHmac("sha256", env.JWT_SECRET).update(fn + "/v1").digest("hex");
      const body = JSON.stringify({ input, until: Date.now() + 25000 });
      payload = { body, mac: createHmac("sha256", key).update(body).digest("hex") };
    }
    const id = randomUUID();
    const file = join(dir, id);
    writeFileSync(file, JSON.stringify(payload));
    const suffix = prod && kind === "church-store" ? ":lifecycle" : "";
    const reply = aws("lambda", "invoke", "--function-name", fn + suffix, "--payload", "fileb://" + file, file + ".out");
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
      (SELECT count(*) FROM demoChurchStorage WHERE engine<>'sqlite2') otherAssignments,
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
  }
  if (operation === "inventory") {
    await inventory();
    const functions = aws("lambda", "list-functions").Functions;
    const otherApps = functions.filter(f => !f.FunctionName.startsWith(api+"-") &&
      Object.values(f.Environment?.Variables || {}).some(value => /^mysql:/i.test(value)));
    console.log("Other Lambda functions with MySQL connections", otherApps.length);
    const instances = aws("rds", "describe-db-instances").DBInstances.filter(r => ["mysql", "mariadb"].includes(r.Engine));
    console.log("Regional MySQL-compatible RDS instances", instances.length);
    for (const instance of instances) {
      const count = functions.filter(f => Object.values(f.Environment?.Variables || {}).some(value =>
        value.includes(instance.Endpoint.Address))).length;
      const end = Date.now();
      const { Datapoints } = aws("cloudwatch", "get-metric-statistics", "--namespace", "AWS/RDS",
        "--metric-name", "DatabaseConnections", "--dimensions", "Name=DBInstanceIdentifier,Value=" + instance.DBInstanceIdentifier,
        "--start-time", new Date(end - 7 * 86400000).toISOString(), "--end-time", new Date(end).toISOString(),
        "--period", "3600", "--statistics", "Maximum");
      console.log("RDS weekly hourly samples", Datapoints.length, "peak connections",
        Datapoints.length ? Math.max(...Datapoints.map(d => d.Maximum)) : "unknown");
      const recent = Datapoints.filter(d => Date.parse(d.Timestamp) >= end - 3 * 3600000);
      console.log("Recent hourly samples", recent.length, "peak connections",
        recent.length ? Math.max(...recent.map(d => d.Maximum)) : "unknown");
      console.log("Lambda functions referencing one RDS instance", count, "deletion protection", !!instance.DeletionProtection);
    }
  }
  if (["canary", "enable"].includes(operation)) {
    const worker = input => invoke("church-store", input);
    assert(worker({ op: "health", church: "REGCHECK001" }).archive);
    // No assignment, directory membership, public URL or real user is created.
    const church = "ARC" + randomBytes(6).toString("base64url");
    const layout = prod ? {} : { layout: demoTenantLayout(JSON.parse((await sql`SELECT body FROM directoryLayouts WHERE version=1`.execute(db)).rows[0].body)) };
    worker({ op: "create", church, ...layout });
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
