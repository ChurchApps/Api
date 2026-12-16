// The optional routing report is encrypted by the runner before retention. No names or credentials in the report.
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
function routing(churches, sites) {
  const active = churches.filter((r) => r.active);
  const owners = new Map();
  for (const row of active) {
    const key = subDomainKey(row.value);
    if (!key) continue;
    if (!owners.has(key)) owners.set(key, []);
    owners.get(key).push(row);
  }
  const groups = [...owners.values()].filter((g) => g.length > 1);
  const normalized = groups.filter((g) => new Set(g.map((r) => r.value)).size > 1);
  const used = groups.filter((g) => g.filter((r) => r.recent).length > 1);
  const overlap = sites.filter((s) => owners.get(subDomainKey(s.value))?.some((r) => r.id !== s.id));
  return {
    ...conflicts(active, subDomainKey),
    invalidRecent: active.filter((r) => r.recent && r.value && !subDomainKey(r.value)).length,
    groups: groups.length,
    churchesInGroups: groups.flat().length,
    distinctSpellings: normalized.length,
    multipleRecent: used.length,
    sites: sites.length,
    siteOverlap: overlap.length,
  };
}
exports.routing = routing;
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
    const [users] = await db.query(
      "SELECT /*+ MAX_EXECUTION_TIME(8000) */ email AS value,lastLogin>=UTC_TIMESTAMP()-INTERVAL 180 DAY AS recent FROM users LIMIT 500001",
    );
    const [churches] = await db.query(
      "SELECT /*+ MAX_EXECUTION_TIME(8000) */ c.id,c.subDomain AS value,c.archivedDate IS NULL AS active, EXISTS(SELECT 1 FROM userChurches u WHERE u.churchId=c.id AND u.lastAccessed>=UTC_TIMESTAMP()-INTERVAL 180 DAY) AS recent FROM churches c LIMIT 200001",
    );
    assert(users.length <= 500000 && churches.length <= 200000);
    phase = "routing";
    const [sites] = await db.query(
      "SELECT /*+ MAX_EXECUTION_TIME(8000) */ churchId AS id,routeKey AS value FROM demoOwnedRoutes WHERE kind='site' LIMIT 200001",
    );
    assert(sites.length <= 200000);
    const { routes, confirm } = JSON.parse(event);
    if (confirm) {
      phase = "review";
      assert(routes === false);
      const preview = await require("./subdomain-plan.cjs").preview(db, churches, sites);
      phase = "verify-and-apply";
      return await require("./number-subdomains.cjs")(db, preview, confirm, (name) => { phase = name; });
    }
    if (routes === true) {
      phase = "owners";
      return await require("./subdomain-plan.cjs").preview(db, churches, sites);
    }
    return {
      users: {
        ...conflicts(users, emailKey),
        invalidRecent: users.filter((r) => r.recent && r.value && !emailKey(r.value)).length,
      },
      churches: conflicts(churches, subDomainKey),
      active: routing(churches, sites),
      estimates,
    };
  } catch {
    return { phase };
  } finally {
    if (db) db.destroy();
  }
};
