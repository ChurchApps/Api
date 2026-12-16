import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import mysql from "mysql2/promise";
import profiles from "aws-ssl-profiles";
import { modules } from "../../src/shared/infrastructure/demo/ChurchStore.ts";
import { getLayout } from "../church-store/layout.ts";
import { checkFile, checkSqlite, databaseConfig, exportSqlite, ident, readSqlite, sqliteRows } from "../church-store/transfer.mjs";
import { indexOwnedRoutes, indexResources } from "../../deploy/church-store/registry.mjs";
import lifecycle from "../../deploy/church-store/lifecycle.cjs";

const usage = "Expected audit, preflight DIR, prepare DIR, or publish DIR";
const [mode, dir, extra] = process.argv.slice(2);
assert(!extra && ((mode === "audit" && !dir) || (["preflight", "prepare", "publish"].includes(mode) && dir)), usage);
assert.equal(process.env.GITHUB_ACTIONS, "true");
assert.equal(process.env.GITHUB_REPOSITORY, "ChurchApps/Api");
assert.equal(process.env.GITHUB_REF, "refs/heads/main");
assert.equal(process.env.AWS_REGION, "us-east-2");
process.umask(0o077);
const aws = (...args) => execFileSync("aws", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const json = (...args) => JSON.parse(aws(...args, "--output", "json"));
const digest = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
const slug = (id) => { assert.match(id, /^[A-Za-z0-9_-]{11}$/); return id; };

function demoConfig() {
  const web = json("lambda", "get-function-configuration", "--function-name", "api-demo-web").Environment.Variables;
  assert.equal(web.STAGE, "demo");
  assert.equal(web.ENVIRONMENT, "demo");
  for (const mod of modules) {
    const key = mod.toUpperCase() + "_CONNECTION_STRING";
    const url = aws("ssm", "get-parameter", "--name", `/demo/${mod}Api/connectionString`, "--with-decryption", "--query", "Parameter.Value", "--output", "text");
    assert(url.startsWith("mysql://") && web[key] === url, `Demo connection mismatch for ${mod}`);
    process.env[key] = url;
  }
  const { endpoint, schemas } = databaseConfig();
  // A dedicated demo endpoint can have plain module schema names. Match the
  // same host + schema rule as sourceConfig, in addition to the exact matches
  // against both the deployed function and the demo SSM namespace above.
  for (const [module, schema] of schemas) {
    const source = endpoint.host + " " + schema;
    assert(/demo/i.test(source) && !/prod/i.test(source), "Expected a demo MySQL source for " + module);
  }
  return { endpoint, schemas };
}

function requireFence() {
  const { StackResourceSummaries } = json("cloudformation", "list-stack-resources", "--stack-name", "api-demo");
  const functions = StackResourceSummaries.filter((resource) => resource.ResourceType === "AWS::Lambda::Function");
  assert(functions.some((resource) => resource.PhysicalResourceId === "api-demo-web"));
  for (const { PhysicalResourceId: name } of functions) {
    assert.match(name, /^api-demo-[A-Za-z0-9]+$/);
    assert.equal(json("lambda", "get-function-concurrency", "--function-name", name).ReservedConcurrentExecutions, 0, `${name} is not fenced`);
  }
}

async function inventory(db, locking = false) {
  const [rows] = await db.query(`SELECT c.id, c.archivedDate IS NOT NULL AS archived, s.churchId AS assigned, s.engine
    FROM churches c LEFT JOIN demoChurchStorage s ON s.churchId=c.id ORDER BY BINARY c.id${locking ? " FOR UPDATE" : ""}`);
  const [orphans] = await db.query(`SELECT s.churchId FROM demoChurchStorage s LEFT JOIN churches c ON c.id=s.churchId
    WHERE c.id IS NULL ORDER BY BINARY s.churchId`);
  assert.equal(new Set(rows.map(({ id }) => id.toLowerCase())).size, rows.length, "Ambiguous demo church IDs");
  for (const row of rows) {
    slug(row.id);
    assert(row.assigned === null || row.id === row.assigned && ["mysql", "sqlite", "sqlite2"].includes(row.engine), "Unexpected demo assignment");
  }
  return { churches: rows.map(({ id, archived, engine }) => ({ id, archived: Boolean(archived), engine })), orphans: orphans.map(({ churchId }) => slug(churchId)) };
}

const resources = [["form", "membership", "forms"], ["planType", "doing", "planTypes"], ["file", "content", "files"], ["conversation", "messaging", "conversations"]];

async function rebuildOwnedRoutes(db, church, snapshot) {
  const domains = ident(lifecycle.physical("membership", "domains", lifecycle.physicalVersion(snapshot)));
  const owners = new Map();
  for (const row of snapshot.prepare(`SELECT id,domainName,siteId,churchId FROM ${domains} ORDER BY id COLLATE BINARY`).iterate()) {
    assert.equal(row.churchId, church);
    const key = row.domainName?.trim().toLowerCase();
    if (!key) continue;
    const owner = owners.get(key);
    if (owner) assert.equal(row.siteId || "", owner.siteId || "", "Domain routes to multiple sites in one tenant");
    else owners.set(key, row);
  }
  await indexOwnedRoutes({
    execute(sql, args) {
      if (sql.startsWith("DELETE FROM demoOwnedRoutes")) {
        return db.execute(sql + " AND kind IN ('roleUser','site','domain','apiKey','device','pairing')", args);
      }
      if (args.length === 4 && args[0] === "domain" && owners.get(args[1])?.id !== args[3]) return;
      return db.execute(sql, args);
    },
  }, church, snapshot);
}

async function publish(db, schemas, plan) {
  const applied = JSON.parse(readFileSync(join(dir, "applied.json"), "utf8"));
  assert.equal(applied.plan, digest(join(dir, "plan.json")));
  assert.deepEqual(applied.churches.map(({id}) => id), plan.candidates.map(({id}) => id));
  assert.deepEqual(await inventory(db, true), plan.inventory, "Demo assignments changed during offline work");
  for (const candidate of plan.candidates) {
    const { id, engine, archived, checksum } = candidate;
    const receipt = applied.churches.find((entry) => entry.id === id);
    if (receipt.skipped) {
      assert(archived && receipt.skipped === "retired SQLite file");
      console.log("Archived demo church retained on MySQL", id);
      continue;
    }
    const original = join(dir, id + ".sqlite");
    assert.equal(digest(original), checksum);
    await checkFile(original, db, schemas, id);
    const file = join(dir, "applied", id + ".sqlite");
    assert.equal(digest(file), receipt.checksum);
    const snapshot = readSqlite(file);
    try {
      const layout = checkSqlite(snapshot, id);
      await rebuildOwnedRoutes(db, id, snapshot);
      await db.execute("DELETE FROM demoPublicOwners WHERE churchId=?", [id]);
      for (const [kind, mod, name] of resources) {
        const t = layout.find((entry) => entry.module === mod && entry.name === name);
        assert(t, `No local ${kind} table`);
        const column = t.columns.findIndex((c) => c.name === "id");
        assert(column >= 0);
        const source = { query: (sql, args) => db.query(sql.replace(`FROM ${name} `, `FROM ${ident(schemas.get(mod))}.${ident(name)} `), args) };
        await indexResources(db, id, sqliteRows(snapshot, t, id).map((row) => row[column]), kind, source);
      }
      const [result] = engine === null
        ? await db.execute("INSERT INTO demoChurchStorage(churchId,engine) VALUES(?,'sqlite2')", [id])
        : await db.execute("UPDATE demoChurchStorage SET engine='sqlite2' WHERE churchId=? AND engine=?", [id, engine]);
      assert.equal(result.affectedRows, 1);
    } finally {
      snapshot.close();
    }
  }
  const [policy] = await db.execute("UPDATE demoStorageSettings SET newChurchEngine='sqlite2' WHERE id=1");
  assert.equal(policy.affectedRows, 1);
  const after = await inventory(db);
  assert(after.churches.every(({ archived, engine }) => archived || engine === "sqlite2"), "Active demo churches still require MySQL tenant tables");
  await db.commit();
  console.log("Verified active demo assignments and admissions use sqlite2", after.churches.filter(({archived}) => !archived).length);
}

let db;
try {
  if (mode === "publish" || mode === "prepare") requireFence();
  const { endpoint, schemas } = demoConfig();
  db = await mysql.createConnection({ ...endpoint, database: schemas.get("membership"), charset: "utf8mb4", timezone: "Z",
    ssl: { ca: profiles.ca, rejectUnauthorized: true, verifyIdentity: true }, dateStrings: true, jsonStrings: true,
    supportBigNumbers: true, bigNumberStrings: true, connectTimeout: 12000 });
  await db.query("SET time_zone='+00:00'");
  await db.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
  await db.query("START TRANSACTION WITH CONSISTENT SNAPSHOT" + (mode === "publish" ? "" : ", READ ONLY"));
  const current = await inventory(db);
  if (mode === "audit") console.log(JSON.stringify(current));
  if (mode === "prepare" || mode === "preflight") {
    assert(current.churches.some(({ id }) => id === "CHU00000001"), "Seeded demo church missing");
    assert.equal(current.orphans.length, 0, "Investigate orphaned demo assignments before migration");
    mkdirSync(dir, { recursive: true });
    const layout = await getLayout();
    const candidates = [];
    for (const church of current.churches.filter(({ engine }) => engine !== "sqlite2")) {
      const path = join(dir, church.id + ".sqlite");
      const result = await exportSqlite(path, db, schemas, church.id, layout);
      candidates.push({ ...church, checksum: digest(path), rows: result.rows });
      console.log("Verified source export", church.archived ? "archived" : "active", result.rows, "rows");
    }
    writeFileSync(join(dir, "plan.json"), JSON.stringify({ inventory: current, candidates }), { flag: "wx" });
  }
  if (mode === "publish") await publish(db, schemas, JSON.parse(readFileSync(join(dir, "plan.json"), "utf8")));
} catch (error) {
  console.error("Demo tenant preparation stopped", error.sqlState ? error.code : error.message.split("\n")[0].slice(0,140),
    error.stack?.match(/(?:transfer-core|tenants|registry)\.mjs:\d+/)?.[0]);
  process.exitCode = 1;
} finally {
  if (db) {
    await db.rollback();
    await db.end();
  }
}
