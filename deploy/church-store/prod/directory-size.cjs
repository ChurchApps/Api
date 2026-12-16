// The fixed query runs inside the VPC. Only counts leave the temporary function.
const { createHash } = require("node:crypto");
const assert = require("node:assert/strict");
const { createConnection } = require("mysql2/promise");
const { ca } = require("aws-ssl-profiles");
const { DatabaseUrlParser } = require("../../../src/shared/helpers/DatabaseUrlParser.ts");
const { emailKey, subDomainKey } = require("../../../tools/shared-trial/language.mjs");
function conflicts(rows, key) {
  let invalid = 0,
    duplicates = 0;
  const seen = new Set();
  for (const { value } of rows) {
    if (value == null || value === "") continue;
    const id = key(value);
    if (!id) invalid++;
    else if (seen.has(id)) duplicates++;
    else seen.add(id);
  }
  return { rows: rows.length, invalid, duplicates };
}
exports.conflicts = conflicts;
exports.handler = async (event) => {
  let db,
    phase = "challenge";
  try {
    assert(typeof event === "string" && Date.now() < Number(process.env.EXPIRES));
    assert.equal(createHash("sha256").update(event).digest("hex"), process.env.CHALLENGE);
    phase = "connect";
    const { host, port, database, user, password } = DatabaseUrlParser.parseConnectionString(JSON.parse(event).url);
    db = await createConnection({
      host,
      port,
      database,
      user,
      password,
      charset: "utf8mb4",
      connectTimeout: 5000,
      ssl: { ca, rejectUnauthorized: true, verifyIdentity: true },
    });
    await db.query("START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY");
    phase = "estimates";
    const [sizes] = await db.query(
      "SELECT table_name AS tbl,table_rows AS n FROM information_schema.tables WHERE table_schema=database()",
    );
    const estimates = {};
    for (const name of ["userChurches", "accessLogs", "demoChurchStorage", "demoOwnedRoutes", "demoPublicOwners"]) {
      const row = sizes.find((r) => r.tbl === name);
      if (row) estimates[name] = Number(row.n);
    }
    phase = "keys";
    const [users] = await db.query("SELECT /*+ MAX_EXECUTION_TIME(8000) */ email AS value FROM users LIMIT 500001");
    const [churches] = await db.query(
      "SELECT /*+ MAX_EXECUTION_TIME(8000) */ subDomain AS value FROM churches LIMIT 200001",
    );
    assert(users.length <= 500000 && churches.length <= 200000);
    return { users: conflicts(users, emailKey), churches: conflicts(churches, subDomainKey), estimates };
  } catch {
    return { phase };
  } finally {
    if (db) db.destroy();
  }
};
