import mysql from "mysql2/promise";
import sslProfiles from "aws-ssl-profiles";
import { DatabaseUrlParser } from "../../../../src/shared/helpers/DatabaseUrlParser.ts";
import { ownedRouteKey } from "../../../../src/shared/infrastructure/demo/ownedRoutes.ts";
import { churchFilter, ident, readSqlite, requireCondition } from "../../../../tools/church-store/transfer-core.mjs";
import lifecycle from "../../lifecycle.cjs";
import { church as ironwoodId } from "./transfer.mjs";
const church = ironwoodId;

const routeKinds = [
  { kind: "site", module: "membership", table: "sites", column: "subDomain" },
  { kind: "domain", module: "membership", table: "domains", column: "domainName" },
  { kind: "apiKey", module: "membership", table: "apiKeys", column: "prefix" },
  { kind: "device", module: "messaging", table: "devices", column: "deviceId" },
  { kind: "pairing", module: "messaging", table: "devices", column: "pairingCode" },
];
const resourceKinds = [
  { kind: "form", module: "membership", table: "forms", column: "id" },
  { kind: "planType", module: "doing", table: "planTypes", column: "id" },
  { kind: "file", module: "content", table: "files", column: "id" },
  { kind: "conversation", module: "messaging", table: "conversations", column: "id" },
];
const directoryTables = ["demoChurchStorage", "demoOwnedRoutes", "demoPublicOwners"];
const resourceIdPattern = /^[A-Za-z0-9_-]{1,11}$/;
const entityIdPattern = /^[\x20-\x7e]{1,11}$/;
const manifestSql = "CREATE TABLE manifest (church TEXT PRIMARY KEY, layout TEXT NOT NULL)";
const churchArgs = [church, church];

export function directoryData(path, church = ironwoodId, { equivalentDomains = false } = {}) {
  const snapshot = readSqlite(path);
  try {
    const manifest = snapshot.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name='manifest'").get();
    requireCondition(manifest?.sql === manifestSql, "Invalid Ironwood manifest");
    requireCondition(
      snapshot.prepare("PRAGMA journal_mode").get().journal_mode === "delete",
      "Expected a standalone Ironwood snapshot",
    );
    const { legacy, physicalVersion } = lifecycle.verify(snapshot, church);
    requireCondition(!legacy, "Invalid Ironwood schema version");
    const read = (module, table, columns, where = "") => {
      const name = ident(lifecycle.physical(module, table, physicalVersion));
      return snapshot.prepare("SELECT churchId," + columns + " FROM " + name + where).all();
    };
    const routeGroups = routeKinds.map(({ kind, module, table, column }) => {
      const keys = new Map();
      const sites = new Map();
      // Devices with a secret are the FreePlay screens managed by the route registry.
      for (const row of read(
        module,
        table,
        "id," + column + " AS value" + (kind === "domain" && equivalentDomains ? ",siteId" : ""),
        table === "devices" ? " WHERE secret IS NOT NULL" : "",
      )) {
        requireCondition(row.churchId === church, "Unexpected church in Ironwood snapshot");
        requireCondition(
          row.value == null || typeof row.value === "string",
          "Invalid Ironwood routing value in " + kind,
        );
        const key = ownedRouteKey(row.value);
        if (!key) continue;
        requireCondition(
          typeof row.id === "string" &&
            entityIdPattern.test(row.id) &&
            Array.from(key).length <= 253 &&
            !key.includes("\0"),
          "Invalid Ironwood routing record in " + kind,
        );
        // Preserve every imported row. Only a proven single destination may share
        // one directory entry. checkModule still rejects all cross-church claims.
        if (kind === "domain" && equivalentDomains) {
          requireCondition(!sites.has(key) || sites.get(key) === row.siteId, "Duplicate Ironwood routing key in domain");
          sites.set(key, row.siteId);
          // Whitespace variants remain in SQLite but cannot establish a host.
          if (row.value.trim() !== row.value) continue;
          if (!keys.has(key) || row.id < keys.get(key)) keys.set(key, row.id);
          continue;
        }
        requireCondition(!keys.has(key), "Duplicate Ironwood routing key in " + kind);
        keys.set(key, row.id);
      }
      requireCondition([...sites.keys()].every((host) => keys.has(host)), "Invalid Ironwood routing record in domain");
      return { kind, module, table, column, keys };
    });
    const resourceGroups = resourceKinds.map(({ kind, module, table, column }) => {
      const keys = new Map();
      for (const row of read(module, table, "id")) {
        requireCondition(row.churchId === church, "Unexpected church in Ironwood snapshot");
        requireCondition(
          typeof row.id === "string" && resourceIdPattern.test(row.id),
          "Unroutable Ironwood public resource ID in " + kind,
        );
        requireCondition(!keys.has(row.id.toLowerCase()), "Duplicate Ironwood public resource ID in " + kind);
        keys.set(row.id.toLowerCase(), row.id);
      }
      return { kind, module, table, column, keys };
    });
    const roleUsers = new Set();
    for (const row of read("membership", "roleMembers", "userId")) {
      requireCondition(row.churchId === church, "Unexpected church in Ironwood snapshot");
      if (row.userId) roleUsers.add(row.userId);
    }
    return { routeGroups, resourceGroups, roleUsers };
  } finally {
    snapshot.close();
  }
}

async function activeChurch(db, lock) {
  const [rows] = await db.execute(
    "SELECT id,name,archivedDate FROM churches WHERE id=?" + (lock ? " FOR UPDATE" : ""),
    [church],
  );
  requireCondition(
    rows.length === 1 && rows[0].id === church && rows[0].name === "Ironwood Church" && rows[0].archivedDate == null,
    "Expected the active Ironwood Church directory entry",
  );
}

async function availableTables(db) {
  const [tables] = await db.query(
    "SELECT table_name AS name,engine AS storageEngine FROM information_schema.tables WHERE table_schema=database() AND table_name IN (?)",
    [directoryTables],
  );
  return new Map(tables.map(({ name, storageEngine }) => [name.toLowerCase(), storageEngine]));
}

async function checkKeys(db, kind, table, column, keys, ownedRoute, church = ironwoodId) {
  keys = [...keys];
  for (let start = 0; start < keys.length; start += 100) {
    const group = keys.slice(start, start + 100);
    const legacyPredicate = ownedRoute
      ? "(" + column + " IN (?) OR LOWER(TRIM(" + column + ")) IN (?))"
      : column + " IN (?)";
    const search = kind ? "kind=? AND " + column + " IN (?)" : legacyPredicate;
    const args = kind ? [kind, group] : ownedRoute ? [group, group] : [group];
    const [rows] = await db.query(
      "SELECT /*+ MAX_EXECUTION_TIME(5000) */ 1 FROM " +
        table +
        " WHERE " +
        search +
        " AND NOT (CAST(churchId AS BINARY) <=> CAST(? AS BINARY)) LIMIT 1",
      [...args, church],
    );
    requireCondition(!rows.length, "Ironwood route conflicts in " + (kind || table + "." + column));
  }
}

export async function checkModule(db, data, module, church = ironwoodId) {
  for (const group of data.routeGroups.filter((group) => group.module === module)) {
    await checkKeys(db, null, group.table, group.column, group.keys.keys(), true, church);
  }
  for (const group of data.resourceGroups.filter((group) => group.module === module)) {
    await checkKeys(db, null, group.table, group.column, group.keys.values(), false, church);
  }
}

async function checkDirectories(db, data, tables) {
  if (tables.has("demoownedroutes")) {
    for (const group of data.routeGroups)
      await checkKeys(db, group.kind, "demoOwnedRoutes", "routeKey", group.keys.keys(), false);
  }
  if (tables.has("demopublicowners")) {
    for (const group of data.resourceGroups)
      await checkKeys(db, group.kind, "demoPublicOwners", "resourceId", group.keys.values(), false, church);
  }
}

export async function seedDirectories(db, data, church = ironwoodId) {
  let ownedRoutes = 0;
  let publicOwners = 0;
  const users = new Set();
  for (const userId of data.roleUsers) {
    const [rows] = await db.execute("SELECT id FROM users WHERE id=?", [userId]);
    requireCondition(rows.length <= 1, "Ambiguous Ironwood role account");
    if (rows.length) users.add(rows[0].id);
  }
  for (const id of users) {
    requireCondition(typeof id === "string" && entityIdPattern.test(id), "Invalid Ironwood role account ID");
    await db.execute("INSERT INTO demoOwnedRoutes(kind,routeKey,churchId,entityId) VALUES ('roleUser',?,?,?)", [
      church + "/" + id,
      church,
      id,
    ]);
    ownedRoutes++;
  }
  for (const { kind, keys } of data.routeGroups) {
    if (!keys.size) continue;
    const [result] = await db.query("INSERT INTO demoOwnedRoutes(kind,routeKey,churchId,entityId) VALUES ?", [
      [...keys].map(([key, id]) => [kind, key, church, id]),
    ]);
    requireCondition(
      result.affectedRows === keys.size && !result.warningStatus,
      "Ironwood owned route insert differed",
    );
    ownedRoutes += result.affectedRows;
  }
  for (const { kind, keys } of data.resourceGroups) {
    const ids = [...keys.values()];
    for (let start = 0; start < ids.length; start += 100) {
      const batch = ids.slice(start, start + 100);
      const [result] = await db.query("INSERT INTO demoPublicOwners(kind,resourceId,churchId) VALUES ?", [
        batch.map((id) => [kind, id, church]),
      ]);
      requireCondition(
        result.affectedRows === batch.length && !result.warningStatus,
        "Ironwood public owner insert differed",
      );
      publicOwners += result.affectedRows;
    }
  }
  return { ownedRoutes, publicOwners };
}

// This callback uses the membership transaction supplied by the transfer.
export async function publish(db, snapshotPath, engine) {
  requireCondition(engine === "sqlite2" || engine === "mysql", "Invalid Ironwood placement");
  const tables = await availableTables(db);
  requireCondition(
    directoryTables.every((name) => tables.get(name.toLowerCase()) === "InnoDB"),
    "Invalid Ironwood directory tables",
  );
  await activeChurch(db, true);
  const [assignments] = await db.execute("SELECT churchId,engine FROM demoChurchStorage WHERE churchId=? FOR UPDATE", [
    church,
  ]);
  requireCondition(
    assignments.length === 1 && assignments[0].churchId === church && assignments[0].engine === "paused",
    "Ironwood placement must be paused",
  );
  let data;
  if (engine === "sqlite2") {
    data = directoryData(snapshotPath);
    await checkModule(db, data, "membership");
    await checkDirectories(db, data, tables);
  }
  await db.execute("DELETE FROM demoOwnedRoutes WHERE " + churchFilter, churchArgs);
  await db.execute("DELETE FROM demoPublicOwners WHERE " + churchFilter, churchArgs);
  const counts = data ? await seedDirectories(db, data) : { ownedRoutes: 0, publicOwners: 0 };
  const [result] =
    engine === "sqlite2"
      ? await db.execute(
          "UPDATE demoChurchStorage SET engine='sqlite2' WHERE " + churchFilter + " AND engine='paused'",
          churchArgs,
        )
      : await db.execute("DELETE FROM demoChurchStorage WHERE " + churchFilter + " AND engine='paused'", churchArgs);
  requireCondition(result.affectedRows === 1, "Ironwood placement changed during publication");
  return counts;
}

// Each read uses the production module's own credential. This preflight does not
// reserve keys. The membership directory's unique keys enforce reservations at publication.
export async function checkConflicts(urls, snapshotPath, connect = mysql.createConnection) {
  const data = directoryData(snapshotPath);
  for (const module of ["membership", "doing", "content", "messaging"]) {
    let db;
    try {
      requireCondition(typeof urls?.[module] === "string", "Missing Ironwood directory MySQL URL for " + module);
      const { host, port, user, password, database } = DatabaseUrlParser.parseConnectionString(urls[module]);
      db = await connect({
        host,
        port,
        user,
        password,
        database,
        connectTimeout: 5000,
        multipleStatements: false,
        ssl: { ca: sslProfiles.ca, rejectUnauthorized: true, verifyIdentity: true },
      });
      await db.query("START TRANSACTION READ ONLY");
      if (module === "membership") {
        await activeChurch(db, false);
        await checkDirectories(db, data, await availableTables(db));
      }
      await checkModule(db, data, module);
      await db.commit();
    } catch (error) {
      if (db) await db.rollback().catch(() => {});
      if (error.sqlState || error.code) throw new Error("Ironwood directory preflight failed in " + module);
      throw error;
    } finally {
      if (db) await db.end().catch(() => db.destroy());
    }
  }
  return {
    ownedRoutes: data.routeGroups.reduce((total, group) => total + group.keys.size, 0),
    publicOwners: data.resourceGroups.reduce((total, group) => total + group.keys.size, 0),
  };
}
