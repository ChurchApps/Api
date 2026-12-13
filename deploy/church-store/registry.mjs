// Create the demo-only assignment table. Do not derive assignments from timestamps or seed existing churches.
import { execFileSync } from "node:child_process";
import { createConnection } from "mysql2/promise";
import assert from "node:assert/strict";
assert.equal(process.env.GITHUB_REF, "refs/heads/main");
assert.equal(process.env.GITHUB_ACTIONS, "true");
const value = execFileSync(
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
const db = await createConnection(value);
try {
  const [rows] = await db.query("SELECT COUNT(*) AS n FROM churches");
  assert(Number(rows[0].n) > 0);
  await db.query(
    "CREATE TABLE IF NOT EXISTS demoChurchStorage (churchId varchar(11) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY, engine varchar(8) NOT NULL, assignedAt timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB",
  );
  console.log("Demo registry ready. No churches reassigned.");
} finally {
  await db.end();
}
