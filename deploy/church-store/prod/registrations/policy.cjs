const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { createConnection } = require("mysql2/promise");
const { ca } = require("aws-ssl-profiles");
const { DatabaseUrlParser } = require("../../../../src/shared/helpers/DatabaseUrlParser.ts");

const actions = new Set(["prepare", "enable", "pause", "status", "activity"]);
const policyEngines = new Set(["mysql", "sqlite", "sqlite2"]);
const definitions = {
  demoChurchStorage: {
    columns: "churchId,engine,assignedAt",
    primary: "churchId",
    ddl: "churchId varchar(11) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY, engine varchar(8) NOT NULL, assignedAt timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP",
  },
  demoOwnedRoutes: {
    columns: "kind,routeKey,churchId,entityId",
    primary: "kind,routeKey",
    ddl: `kind varchar(24) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      routeKey varchar(253) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
      churchId varchar(11) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      entityId varchar(11) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      PRIMARY KEY(kind,routeKey), INDEX(churchId,kind,entityId), INDEX(kind,entityId,churchId)`,
  },
  demoPublicOwners: {
    columns: "kind,resourceId,churchId",
    primary: "kind,resourceId",
    ddl: `kind varchar(12) NOT NULL, resourceId varchar(11) CHARACTER SET ascii COLLATE ascii_general_ci NOT NULL,
      churchId varchar(11) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      PRIMARY KEY(kind,resourceId), INDEX(churchId)`,
  },
  demoStorageSettings: {
    columns: "id,newChurchEngine",
    primary: "id",
    ddl: "id tinyint PRIMARY KEY, newChurchEngine varchar(8) NOT NULL",
  },
};
const smokeTables = ["people", "roles", "roleMembers", "rolePermissions", "memberPermissions", "personFields", "settings"];

async function registryTables(db) {
  const names = Object.keys(definitions);
  const [rows] = await db.query(
    "SELECT TABLE_NAME AS name, ENGINE AS engine FROM information_schema.tables WHERE table_schema=database() AND table_name IN (?)",
    [names],
  );
  const tables = new Set();
  for (const { name, engine } of rows) {
    assert(Object.hasOwn(definitions, name) && engine === "InnoDB");
    const { columns, primary } = definitions[name];
    await db.query("SELECT " + columns + " FROM " + name + " LIMIT 0");
    const [index] = await db.query("SHOW INDEX FROM " + name + " WHERE Key_name='PRIMARY'");
    assert.equal(index.sort((a, b) => a.Seq_in_index - b.Seq_in_index).map((row) => row.Column_name).join(","), primary);
    tables.add(name);
  }
  return tables;
}

async function snapshotAssignments(db, present, lock = false) {
  const [rows] = present
    ? await db.query("SELECT churchId,engine,assignedAt FROM demoChurchStorage ORDER BY churchId" + (lock ? " FOR UPDATE" : ""))
    : [[]];
  const digest = createHash("sha256");
  for (const { churchId, engine, assignedAt } of rows) {
    digest.update(JSON.stringify([churchId, engine, assignedAt])).update("\n");
  }
  return { count: rows.length, digest: digest.digest("hex") };
}

async function verifySmoke(db, church) {
  const [rows] = await db.execute(
    `SELECT 1 FROM demoChurchStorage s JOIN churches c ON BINARY c.id=BINARY s.churchId
     WHERE s.churchId=? AND s.engine='sqlite2' AND c.archivedDate IS NULL
       AND s.assignedAt >= NOW() - INTERVAL 1 HOUR AND c.registrationDate >= NOW() - INTERVAL 1 HOUR`,
    [church],
  );
  assert.equal(rows.length, 1);
  for (const table of smokeTables) {
    const [mysql] = await db.execute("SELECT 1 FROM " + table + " WHERE churchId=? LIMIT 1", [church]);
    assert.equal(mysql.length, 0);
  }
  return { sqlite2: true, mysqlTenantTablesChecked: smokeTables.length, mysqlTenantRows: 0 };
}

// One row per combination of activity indicators. Aggregate each source first
// so multiple users and logins cannot inflate church counts. Use the same
// database clock as accessLogs.loginTime and retain churches with no history.
async function activityCounts(db) {
  await db.query("START TRANSACTION READ ONLY");
  try {
    const [counts] = await db.query(`
      SELECT NOW() AS asOf, UTC_TIMESTAMP() AS utc, NOW() - INTERVAL 180 DAY AS cutoff,
             COALESCE(s.engine, 'mysql') AS storage, c.archivedDate IS NOT NULL AS archived,
             CASE WHEN c.registrationDate IS NULL THEN 'unknown'
                  WHEN c.registrationDate < NOW() - INTERVAL 180 DAY THEN 'old' ELSE 'new' END AS ageBand,
             CASE WHEN l.lastLogin IS NULL THEN 'none'
                  WHEN l.lastLogin < NOW() - INTERVAL 180 DAY THEN 'old' ELSE 'recent' END AS loginBand,
             CASE WHEN u.lastAccess IS NULL THEN 'none'
                  WHEN u.lastAccess < NOW() - INTERVAL 180 DAY THEN 'old' ELSE 'recent' END AS accessBand,
             COUNT(*) AS churches
        FROM churches c
        LEFT JOIN demoChurchStorage s ON s.churchId=c.id
        LEFT JOIN (SELECT churchId, MAX(loginTime) AS lastLogin FROM accessLogs GROUP BY churchId) l ON l.churchId=c.id
        LEFT JOIN (SELECT churchId, MAX(lastAccessed) AS lastAccess FROM userChurches GROUP BY churchId) u ON u.churchId=c.id
       GROUP BY storage, archived, ageBand, loginBand, accessBand
       ORDER BY storage, archived, ageBand, loginBand, accessBand`);
    const [[{ total }]] = await db.query("SELECT COUNT(*) AS total FROM churches");
    assert.equal(counts.reduce((sum, row) => sum + Number(row.churches), 0), Number(total));
    return { total, counts };
  } finally {
    await db.rollback();
  }
}

async function runPolicy(db, action, testChurch = "") {
  assert(actions.has(action));
  assert(testChurch === "" ||
    (action === "status" && /^[A-Za-z0-9_-]{11}$/.test(testChurch) && testChurch !== "Hchi650pfrH" && testChurch !== "2ZSd14aDYE4"));
  if (action === "activity") return activityCounts(db);
  const readOnly = action === "status";
  const preparation = action === "prepare";
  let tables = await registryTables(db);
  let beforePreparation;
  if (preparation) {
    beforePreparation = await snapshotAssignments(db, tables.has("demoChurchStorage"));
    // DDL auto-commits. Create only missing tables before locking the policy row.
    for (const [name, { ddl }] of Object.entries(definitions)) {
      if (!tables.has(name)) await db.query("CREATE TABLE IF NOT EXISTS " + name + " (" + ddl + ") ENGINE=InnoDB");
    }
    tables = await registryTables(db);
  }
  const ready = tables.size === Object.keys(definitions).length;
  assert(readOnly || ready);
  const hasPolicy = tables.has("demoStorageSettings");
  const hasAssignments = tables.has("demoChurchStorage");
  // Match registration's lock order: policy row, then assignment rows.
  await db.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
  await db.query(readOnly ? "START TRANSACTION READ ONLY" : "START TRANSACTION");
  try {
    const policy = async (lock = false) => {
      if (!hasPolicy) return null;
      const [[row]] = await db.query("SELECT newChurchEngine AS engine FROM demoStorageSettings WHERE id=1" + (lock ? " FOR UPDATE" : ""));
      assert(!row || policyEngines.has(row.engine));
      return row?.engine ?? null;
    };
    const previous = await policy(!readOnly);
    const before = await snapshotAssignments(db, hasAssignments, !readOnly);
    if (beforePreparation) assert.deepEqual(before, beforePreparation);
    let expected = previous;
    if (preparation && previous === null) {
      await db.execute("INSERT INTO demoStorageSettings (id,newChurchEngine) VALUES (1,'mysql')");
      expected = "mysql";
    } else if (action === "enable" || action === "pause") {
      assert(previous !== null);
      expected = action === "enable" ? "sqlite2" : "mysql";
      if (previous !== expected) {
        const [result] = await db.execute("UPDATE demoStorageSettings SET newChurchEngine=? WHERE id=1", [expected]);
        assert.equal(result.affectedRows, 1);
      }
    }
    assert.equal(await policy(), expected);
    const after = readOnly ? before : await snapshotAssignments(db, hasAssignments, true);
    assert.deepEqual(after, before);
    const smoke = testChurch ? await verifySmoke(db, testChurch) : undefined;
    if (readOnly) await db.rollback();
    else await db.commit();
    return {
      ready: ready && expected !== null,
      previousPolicy: previous,
      policy: expected,
      assignments: after.count,
      ...(!readOnly && { assignmentsUnchanged: true }),
      ...(smoke && { smoke }),
    };
  } catch (error) {
    await db.rollback();
    throw error;
  }
}

exports.runPolicy = runPolicy;
exports.handler = async (event) => {
  let db;
  let phase = "challenge";
  try {
    assert(typeof event === "string" && /^[a-f0-9]{64}$/.test(process.env.CHALLENGE) &&
      Date.now() < Number(process.env.EXPIRES) &&
      createHash("sha256").update(event).digest("hex") === process.env.CHALLENGE);
    const { action, nonce, url, testChurch } = JSON.parse(event);
    assert(actions.has(action) && /^[a-f0-9]{32}$/.test(nonce));
    phase = "connect";
    db = await createConnection({
      ...DatabaseUrlParser.parseConnectionString(url),
      connectTimeout: 5000,
      dateStrings: true,
      ssl: { ca, rejectUnauthorized: true, verifyIdentity: true },
      multipleStatements: false,
    });
    await db.query("SET SESSION MAX_EXECUTION_TIME=5000");
    await db.query("SET SESSION innodb_lock_wait_timeout=5");
    phase = "policy";
    const report = await runPolicy(db, action, testChurch);
    return { ok: true, report };
  } catch (error) {
    return { ok: false, phase, code: /^(ER_[A-Z_]+|ERR_ASSERTION)$/.test(error.code) ? error.code : "CHECK_FAILED" };
  } finally {
    // A failed socket close cannot change the result of a committed transaction.
    if (db) db.destroy();
  }
};
