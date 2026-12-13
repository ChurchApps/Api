// Create the demo-only assignment table. Do not derive assignments from timestamps or seed existing churches.
import { execFileSync } from "node:child_process";
import { createConnection } from "mysql2/promise";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export async function ensurePublicRegistry(db) {
  await db.query(
    "CREATE TABLE IF NOT EXISTS demoStorageSettings (id tinyint PRIMARY KEY, newChurchEngine varchar(8) NOT NULL) ENGINE=InnoDB",
  );
  await db.query(
    "INSERT INTO demoStorageSettings (id, newChurchEngine) VALUES (1,'sqlite') ON DUPLICATE KEY UPDATE id=id",
  );
  await db.query(
    "CREATE TABLE IF NOT EXISTS demoPublicOwners (kind varchar(12) NOT NULL, resourceId varchar(11) CHARACTER SET ascii COLLATE ascii_general_ci NOT NULL, PRIMARY KEY(kind, resourceId), churchId varchar(11) CHARACTER SET ascii COLLATE ascii_bin NOT NULL, INDEX (churchId)) ENGINE=InnoDB",
  );
}

// Call in the same transaction as a local seeding or an offline index update.
export async function indexResources(db, church, resourceIds, kind = "form", source = db, doingSchema = "") {
  assert(["form", "planType"].includes(kind));
  assert(!doingSchema || /^doing_sqval[a-z0-9]+$/.test(doingSchema));
  const table = kind === "form" ? "forms" : (doingSchema ? doingSchema + "." : "") + "planTypes";
  assert.match(church, /^[A-Za-z0-9_-]{11}$/);
  for (let start = 0; start < resourceIds.length; start += 100) {
    const ids = resourceIds.slice(start, start + 100);
    assert(ids.every((id) => typeof id === "string" && /^[A-Za-z0-9_-]{1,11}$/.test(id)));
    const [mysqlConflicts] = await source.query(
      "SELECT id FROM " + table + " WHERE id IN (?) AND NOT (CAST(churchId AS BINARY) <=> CAST(? AS BINARY))",
      [ids, church],
    );
    assert.equal(mysqlConflicts.length, 0, "A public resource ID is already in use by another MySQL church");
    await db.query(
      "INSERT INTO demoPublicOwners (kind, resourceId, churchId) VALUES ? ON DUPLICATE KEY UPDATE resourceId=resourceId",
      [ids.map((id) => [kind, id, church])],
    );
    const [collisions] = await db.query(
      "SELECT resourceId FROM demoPublicOwners WHERE kind=? AND resourceId IN (?) AND churchId<>?",
      [kind, ids, church],
    );
    assert.equal(collisions.length, 0, "A public resource ID is registered to another church");
  }
}

async function backfill(db, church, kind, source) {
  assert.equal(process.env.AWS_REGION, "us-east-2");
  assert.match(church, /^[A-Za-z0-9_-]{11}$/);
  const [assignments] = await db.execute("SELECT engine FROM demoChurchStorage WHERE churchId=?", [church]);
  assert.equal(assignments[0]?.engine, "sqlite");
  const directory = mkdtempSync(join(tmpdir(), "demo-form-index-"));
  const path = join(directory, "result.json");
  const ids = [];
  try {
    for (;;) {
      const request = {
        op: "query",
        church,
        module: kind === "form" ? "membership" : "doing",
        sql:
          "SELECT id FROM " +
          (kind === "form" ? "forms" : "planTypes") +
          " WHERE churchId=? AND id>? ORDER BY id LIMIT 200",
        args: [church, ids.at(-1) ?? ""],
      };
      execFileSync(
        "aws",
        [
          "lambda",
          "invoke",
          "--region",
          "us-east-2",
          "--function-name",
          "api-demo-church-store",
          "--cli-binary-format",
          "raw-in-base64-out",
          "--payload",
          JSON.stringify(request),
          path,
        ],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      const reply = JSON.parse(readFileSync(path, "utf8"));
      assert(reply.ok && reply.church === church && Array.isArray(reply.rows));
      ids.push(...reply.rows.map((row) => row.id));
      if (reply.rows.length < 200) break;
    }
    await db.beginTransaction();
    try {
      await indexResources(db, church, ids, kind, source);
      await db.commit();
    } catch (error) {
      await db.rollback();
      throw error;
    }
    console.log("Indexed " + ids.length + " " + kind + " routes");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  assert.equal(process.env.GITHUB_REF, "refs/heads/main");
  assert.equal(process.env.GITHUB_ACTIONS, "true");
  const [option, church] = process.argv.slice(2);
  const admissions = option === "--admissions" && ["mysql", "sqlite"].includes(church) && process.argv.length === 4;
  assert(
    admissions || ((!option || option === "--backfill-active") && !church) ||
      (option === "--backfill" && church && process.argv.length === 4),
    "Expected --backfill CHURCH, --backfill-active or no arguments",
  );
  const connection = (module) =>
    execFileSync(
      "aws",
      [
        "ssm",
        "get-parameter",
        "--name",
        "/demo/" + module + "Api/connectionString",
        "--with-decryption",
        "--query",
        "Parameter.Value",
        "--output",
        "text",
      ],
      { encoding: "utf8" },
    ).trim();
  const db = await createConnection(connection("membership"));
  try {
    const [rows] = await db.query("SELECT COUNT(*) AS n FROM churches");
    assert(Number(rows[0].n) > 0);
    await db.query(
      "CREATE TABLE IF NOT EXISTS demoChurchStorage (churchId varchar(11) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY, engine varchar(8) NOT NULL, assignedAt timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB",
    );
    await ensurePublicRegistry(db);
    if (admissions) {
      assert.equal(process.env.AWS_REGION, "us-east-2");
      await db.execute("UPDATE demoStorageSettings SET newChurchEngine=? WHERE id=1", [church]);
      const [policy] = await db.query("SELECT newChurchEngine FROM demoStorageSettings WHERE id=1");
      assert.equal(policy[0]?.newChurchEngine, church);
      console.log("New demo registrations now use " + church + ". Existing assignments unchanged.");
    } else if (option) {
      const assigned = church
        ? [{ churchId: church }]
        : (
            await db.query(
              "SELECT s.churchId FROM demoChurchStorage s JOIN churches c ON c.id=s.churchId WHERE s.engine='sqlite' AND c.archivedDate IS NULL",
            )
          )[0];
      const doing = await createConnection(connection("doing"));
      try {
        for (const row of assigned) {
          await backfill(db, row.churchId, "form", db);
          await backfill(db, row.churchId, "planType", doing);
        }
      } finally {
        await doing.end();
      }
    }
    console.log("Demo registries ready");
  } finally {
    await db.end();
  }
}
