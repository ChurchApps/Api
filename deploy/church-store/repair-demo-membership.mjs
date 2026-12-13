// Only finish the last statement of 2026-10-21_oauth_pkce on the known demo schema.
// Running the whole migration again would try to add columns that already exist.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { createConnection } from "mysql2/promise";

assert.equal(process.env.GITHUB_REF, "refs/heads/main");
assert.equal(process.env.GITHUB_ACTIONS, "true");
assert.equal(process.env.AWS_REGION, "us-east-2");
const result = JSON.parse(readFileSync("migrate-result.json", "utf8"));
assert.equal(result.environment, "demo");
assert.equal(
  result.needsBaseline?.membership,
  "Partly applied: 2026-10-21_oauth_pkce - 2026-10-21_oauth_pkce (failing: oAuthTokens.scopes is varchar(1000) null)",
);
const url = execFileSync(
  "aws",
  [
    "ssm",
    "get-parameter",
    "--name",
    "/demo/membershipApi/connectionString",
    "--with-decryption",
    "--query",
    "Parameter.Value",
    "--output",
    "text",
  ],
  { encoding: "utf8" },
).trim();
const db = await createConnection(url);
try {
  const [cols] = await db.query(
    "select column_type as kind, is_nullable as nullable, column_default as def from information_schema.columns where table_schema=database() and table_name='oAuthTokens' and column_name='scopes'",
  );
  assert.equal(cols.length, 1);
  console.log("Current demo scopes definition", cols[0].kind, cols[0].nullable);
  assert.ok(
    ["varchar(45)", "varchar(500)"].includes(cols[0].kind) && cols[0].nullable === "YES" && cols[0].def === null,
    "Refusing unexpected scopes definition",
  );
  const [history] = await db.query("select count(*) as n from kysely_migration");
  assert.equal(Number(history[0].n), 0);
  const [tables] = await db.query(
    "select table_name as name from information_schema.tables where table_schema=database() and table_name in ('customFields','customFieldValues','churchCustomizations')",
  );
  console.log("Demo customization tables before migration:", tables.length);
  await db.query("ALTER TABLE oAuthTokens MODIFY COLUMN scopes VARCHAR(1000) NULL");
} finally {
  await db.end();
}
