const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { createConnection } = require("mysql2/promise");
const { ca } = require("aws-ssl-profiles");
const { DatabaseUrlParser } = require("../../../../src/shared/helpers/DatabaseUrlParser.ts");
const { church, user, person, email, name, subdomain } = require("./identity.cjs");

// No user-controlled names or SQL. Publish all identifiers in a single commit
// after the file, permissions and first offsite snapshot have been verified.
exports.publish = async function (db, hash, activate) {
  const rows = async (q, values = []) => (await db.execute(q, values))[0];
  assert(/^\$2[aby]\$12\$.{53}$/.test(hash));
  if (activate) {
    await db.query(
      "CREATE TABLE IF NOT EXISTS demoChurchStorage (churchId varchar(11) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY, engine varchar(8) NOT NULL, assignedAt timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB",
    );
    await db.query(
      "CREATE TABLE IF NOT EXISTS demoOwnedRoutes (kind varchar(24) CHARACTER SET ascii COLLATE ascii_bin NOT NULL, routeKey varchar(253) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL, churchId varchar(11) CHARACTER SET ascii COLLATE ascii_bin NOT NULL, entityId varchar(11) CHARACTER SET ascii COLLATE ascii_bin NOT NULL, PRIMARY KEY(kind,routeKey), INDEX(churchId,kind,entityId), INDEX(kind,entityId,churchId)) ENGINE=InnoDB",
    );
    await db.query(
      "CREATE TABLE IF NOT EXISTS demoPublicOwners (kind varchar(12) NOT NULL, resourceId varchar(11) CHARACTER SET ascii COLLATE ascii_general_ci NOT NULL, PRIMARY KEY(kind,resourceId), churchId varchar(11) CHARACTER SET ascii COLLATE ascii_bin NOT NULL, INDEX(churchId)) ENGINE=InnoDB",
    );
  }
  await db.beginTransaction();
  const assignment = await rows("SELECT churchId,engine FROM demoChurchStorage WHERE churchId=? LIMIT 2", [church]);
  if (!assignment.length && activate) {
    const tables = await rows(
      "SELECT table_name AS t FROM information_schema.tables WHERE table_schema=database() AND engine='InnoDB' AND table_name IN ('churches','userChurches','users','demoChurchStorage','demoOwnedRoutes')",
    );
    assert(tables.length === 5);
    for (const [q, args] of [
      ["SELECT id FROM churches WHERE id=? OR subDomain=? LIMIT 1", [church, subdomain]],
      ["SELECT id FROM users WHERE id=? OR email=? LIMIT 1", [user, email]],
      ["SELECT id FROM userChurches WHERE churchId=? OR userId=? OR personId=? LIMIT 1", [church, user, person]],
      ["SELECT id FROM people WHERE id=? OR churchId=? LIMIT 1", [person, church]],
      ["SELECT id FROM roles WHERE churchId=? LIMIT 1", [church]],
      ["SELECT entityId FROM demoOwnedRoutes WHERE churchId=? OR entityId=? LIMIT 1", [church, user]],
    ])
      assert(!(await rows(q, args)).length);
    await rows(
      "INSERT INTO churches (id,name,subDomain,registrationDate,country,timeZone,firstDayOfWeek) VALUES (?,?,?,NOW(),'US','America/Chicago',0)",
      [church, name, subdomain],
    );
    await rows(
      "INSERT INTO users (id,email,password,firstName,lastName,registrationDate) VALUES (?,?,?,'Internal','Pilot',NOW())",
      [user, email, hash],
    );
    await rows(
      "INSERT INTO userChurches (id,userId,churchId,personId,lastAccessed) VALUES ('ahbNZKkowm7',?,?,?,NOW())",
      [user, church, person],
    );
    await rows("INSERT INTO demoChurchStorage(churchId,engine) VALUES (?,'sqlite2')", [church]);
    await rows("INSERT INTO demoOwnedRoutes(kind,routeKey,churchId,entityId) VALUES ('roleUser',?,?,?)", [
      church + "/" + user,
      church,
      user,
    ]);
  }
  const all = await rows("SELECT churchId,engine FROM demoChurchStorage WHERE churchId=? LIMIT 2", [church]);
  assert(all.length === 1 && all[0].churchId === church && all[0].engine === "sqlite2");
  const owners = await rows(
    "SELECT u.id,u.email,uc.personId,c.subDomain FROM userChurches uc JOIN users u ON u.id=uc.userId JOIN churches c ON c.id=uc.churchId WHERE c.id=? AND c.archivedDate IS NULL LIMIT 2",
    [church],
  );
  assert(
    owners.length === 1 &&
      owners[0].id === user &&
      owners[0].email === email &&
      owners[0].personId === person &&
      owners[0].subDomain === subdomain,
  );
  assert(!(await rows("SELECT id FROM people WHERE churchId=? LIMIT 1", [church])).length);
  assert(!(await rows("SELECT id FROM roles WHERE churchId=? LIMIT 1", [church])).length);
  await db.commit();
};
exports.handler = async (event) => {
  let db,
    phase = "challenge";
  try {
    assert(
      typeof event === "string" &&
        Date.now() < Number(process.env.EXPIRES) &&
        createHash("sha256").update(event).digest("hex") === process.env.CHALLENGE,
    );
    const { url, hash, action, auth } = JSON.parse(event);
    phase = "bridge";
    const { LambdaClient, InvokeCommand } = require("@aws-sdk/client-lambda");
    const body = JSON.stringify({ input: { op: "health", church }, until: Date.now() + 25000 });
    const mac = require("node:crypto").createHmac("sha256", auth).update(body).digest("hex");
    const result = await new LambdaClient({ region: "us-east-2", maxAttempts: 1 }).send(
      new InvokeCommand({
        FunctionName: "api-Prod-church-pilot:1",
        Payload: Buffer.from(JSON.stringify({ body, mac })),
      }),
      { abortSignal: AbortSignal.timeout(12000) },
    );
    const health = JSON.parse(Buffer.from(result.Payload).toString());
    assert(health.ok && health.mtls && health.offsite);
    phase = "connect";
    const { host, port, database, user, password } = DatabaseUrlParser.parseConnectionString(url);
    db = await createConnection({
      host,
      port,
      database,
      user,
      password,
      connectTimeout: 5000,
      ssl: { ca, rejectUnauthorized: true, verifyIdentity: true },
      multipleStatements: false,
    });
    phase = "directory";
    await exports.publish(db, hash, action === "activate");
    return { ok: true };
  } catch (error) {
    return { phase, code: /^(ER_[A-Z_]+|ERR_ASSERTION)$/.test(error.code) ? error.code : "CHECK_FAILED" };
  } finally {
    if (db) await db.end();
  }
};
