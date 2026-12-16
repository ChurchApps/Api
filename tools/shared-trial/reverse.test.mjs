import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import mysql from "mysql2/promise";
import { captureReverseBaseline, reverseShared } from "./reverse.mjs";

const fixtureUrl = process.env.SHARED_REVERSE_TEST_URL;
const options = { skip: !fixtureUrl };
const modules = ["membership", "attendance", "doing", "giving", "content", "messaging", "commons"];
const specs = [
  ["membership", "users", "all", { id: "varchar(32) PRIMARY KEY", email: "varchar(90) UNIQUE", name: "varchar(90)" }],
  ["membership", "churches", "all", { id: "varchar(32) PRIMARY KEY", subDomain: "varchar(90)" }],
  ["membership", "userChurches", "all", { id: "varchar(32) PRIMARY KEY", churchId: "varchar(32)", userId: "varchar(32)" }],
  ["membership", "demoOwnedRoutes", "all", { kind: "varchar(32)", routeKey: "varchar(90)", churchId: "varchar(32)" }],
  ["membership", "demoChurchStorage", "all", { churchId: "varchar(32) PRIMARY KEY", engine: "varchar(32)" }],
  ["membership", "roles", "churchZero", { id: "varchar(32) PRIMARY KEY", churchId: "varchar(32)", name: "varchar(90)" }],
  ["attendance", "globalAttendance", "all", { id: "varchar(32) PRIMARY KEY", name: "varchar(90)" }],
  ["doing", "globalDoing", "all", { id: "varchar(32) PRIMARY KEY", name: "varchar(90)" }],
  ["giving", "globalGiving", "all", { id: "varchar(32) PRIMARY KEY", name: "varchar(90)" }],
  ["content", "globalContent", "all", { id: "varchar(32) PRIMARY KEY", name: "varchar(90)" }],
  ["messaging", "devices", "pending", {
    id: "varchar(32) PRIMARY KEY", churchId: "varchar(32)", content: "json", secret: "blob",
    timestamp: "datetime(6)", flag: "bit(4)", amount: "bigint",
  }],
  ["commons", "assets", "all", { id: "varchar(32) PRIMARY KEY", name: "varchar(90) UNIQUE" }],
];

const sqliteKinds = {
  varchar: "TEXT",
  json: "JSON_TEXT",
  blob: "BLOB",
  datetime: "DATETIME",
  bit: "INTEGER",
  bigint: "INTEGER",
};

function manifest() {
  return specs.map(([module, name, scope, types]) => ({
    module,
    name,
    scope,
    columns: Object.entries(types).map(([column, type]) => ({ name: column, kind: /^[a-z]+/.exec(type)[0] })),
  }));
}

function sqliteFixture(t) {
  const temp = mkdtempSync(join(tmpdir(), "api-shared-reverse-"));
  const file = join(temp, "test.sqlite");
  const sqlite = new DatabaseSync(file);
  sqlite.exec("PRAGMA journal_mode=WAL");
  t.after(() => {
    sqlite.close();
    rmSync(temp, { force: true, recursive: true });
  });
  return { sqlite, file };
}

async function setup(t, { scopedAccounts = false } = {}) {
  const source = new URL(fixtureUrl);
  assert.equal(source.protocol, "mysql:");
  assert(["localhost", "127.0.0.1"].includes(source.hostname));
  const endpoint = {
    host: source.hostname,
    port: Number(source.port || 3306),
    user: decodeURIComponent(source.username),
    password: decodeURIComponent(source.password),
  };
  const admin = await mysql.createConnection({ ...endpoint, charset: "utf8mb4" });
  const { sqlite, file } = sqliteFixture(t);
  const suffix = randomBytes(8).toString("hex");
  const configs = Object.fromEntries(modules.map((module) => [
    module,
    { ...endpoint, database: "shared_rev_" + suffix + "_" + module },
  ]));
  const created = [];
  const accounts = [];
  t.after(async () => {
    try {
      for (const account of accounts) await admin.query("DROP USER ?@'%'", [account]);
      for (const database of created) await admin.query("DROP DATABASE ??", [database]);
    } finally {
      await admin.end();
    }
  });
  for (const { database } of Object.values(configs)) {
    await admin.query("CREATE DATABASE ?? CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci", [database]);
    created.push(database);
  }
  if (scopedAccounts) {
    for (const [module, config] of Object.entries(configs)) {
      const account = "rev_" + suffix + "_" + module.slice(0, 6);
      const password = randomBytes(18).toString("hex");
      await admin.query("CREATE USER ?@'%' IDENTIFIED BY ?", [account, password]);
      accounts.push(account);
      await admin.query("GRANT SELECT,INSERT,UPDATE,DELETE,TRIGGER ON ??.* TO ?@'%'", [config.database, account]);
      config.user = account;
      config.password = password;
    }
  }
  const tables = manifest();
  const tableName = (module, name) => "`" + configs[module].database + "`.`" + name + "`";
  const run = (module, name, sql, args = []) => admin.query(sql.replace("%table%", tableName(module, name)), args);
  for (const [i, [module, name, _scope, types]] of specs.entries()) {
    const mysqlColumns = Object.entries(types).map(([column, type]) => "`" + column + "` " + type);
    await run(module, name, "CREATE TABLE %table% (" + mysqlColumns.join(",") + ") ENGINE=InnoDB");
    const sqliteColumns = tables[i].columns.map(({ name: column, kind }) => "`" + column + "` " + sqliteKinds[kind]);
    sqlite.exec("CREATE TABLE " + name + " (" + sqliteColumns.join(",") + ")");
  }
  const both = async (module, name, values) => {
    await run(module, name, "INSERT INTO %table% VALUES (?)", [values]);
    sqlite.prepare("INSERT INTO " + name + " VALUES (" + values.map(() => "?").join(",") + ")").run(...values);
  };
  await both("membership", "users", ["user1", "first@example.invalid", "Old account"]);
  await both("membership", "churches", ["church1", "first"]);
  await both("membership", "userChurches", ["link1", "church1", "user1"]);
  await both("membership", "demoOwnedRoutes", ["site", "first", "church1"]);
  await both("membership", "demoChurchStorage", ["church1", "sqlite2"]);
  await both("membership", "roles", ["global", "0", "Global permission"]);
  await run("membership", "roles", "INSERT INTO %table% VALUES ('local','church1','Tenant permission')");
  await both("messaging", "devices", ["pending", null, null, null, null, null, null]);
  await run("messaging", "devices", "INSERT INTO %table% (id,churchId) VALUES ('assigned','church1')");
  await both("commons", "assets", ["asset1", "Old asset"]);
  const baseline = JSON.parse(JSON.stringify(captureReverseBaseline(sqlite, tables)));
  return { sqlite, file, configs, baseline, run };
}

test("baseline rejects scope leaks without retaining a SQLite transaction", (t) => {
  const { sqlite } = sqliteFixture(t);
  sqlite.exec("CREATE TABLE roles(id TEXT,churchId TEXT,name TEXT); INSERT INTO roles VALUES ('tenant','church1','Other')");
  assert.throws(() => captureReverseBaseline(sqlite, [manifest().find(({ name }) => name === "roles")]), /out-of-scope/);
  assert.equal(sqlite.isTransaction, false);
});

test("reverse sync checks a dry run and atomically restores changes across seven schemas", options, async (t) => {
  const { sqlite, file, configs, baseline, run } = await setup(t);
  const otherWriter = new DatabaseSync(file);
  t.after(() => otherWriter.close());
  sqlite.exec(`
    UPDATE users SET name='Ζωή 山田 🌍' WHERE id='user1';
    INSERT INTO users VALUES ('user2','new@example.invalid','New account');
    INSERT INTO userChurches VALUES ('link2','church1','user2');
    UPDATE churches SET subDomain='new' WHERE id='church1';
    UPDATE demoOwnedRoutes SET routeKey='new';
    INSERT INTO demoChurchStorage VALUES ('church2','sqlite2');
    UPDATE roles SET name='New global permission';
    INSERT INTO globalAttendance VALUES ('att1','New attendance');
    INSERT INTO globalDoing VALUES ('do1','New activity');
    INSERT INTO globalGiving VALUES ('give1','New donation');
    INSERT INTO globalContent VALUES ('content1','New content');
    DELETE FROM devices WHERE id='pending';
    UPDATE assets SET name='New asset';
  `);
  sqlite.prepare("INSERT INTO devices VALUES (?,?,?,?,?,?,?)").run(
    "new",
    "0",
    '{"nested":{"text":"שלום","large":9007199254740993},"valid":true}',
    Buffer.from([0, 231, 255]),
    "2026-12-15 21:14:00.000019",
    13,
    9223372036854775807n,
  );
  await run("membership", "roles", "UPDATE %table% SET name='Tenant moved separately' WHERE id='local'");
  await run("messaging", "devices", "INSERT INTO %table% (id,churchId) VALUES ('assigned2','church2')");
  const preview = await reverseShared(sqlite, configs, baseline);
  assert.equal(preview.dryRun, true);
  assert.equal(preview.changedTables.length, 12);
  assert.equal((await run("membership", "users", "SELECT id FROM %table%"))[0].length, 1);

  const restore = reverseShared(sqlite, configs, baseline, { dryRun: false });
  assert.throws(() => otherWriter.exec("UPDATE users SET name='concurrent'"), (err) => err.errcode === 5);
  const applied = await restore;
  assert.equal(applied.tables, 12);
  assert.deepEqual(applied.changedTables, preview.changedTables);
  assert.deepEqual(
    (await run("membership", "users", "SELECT name FROM %table% ORDER BY id"))[0].map((row) => row.name),
    ["Ζωή 山田 🌍", "New account"],
  );
  const [[route]] = await run("membership", "demoOwnedRoutes", "SELECT routeKey,churchId FROM %table%");
  assert.deepEqual(route, { routeKey: "new", churchId: "church1" });
  assert.equal((await run("membership", "roles", "SELECT name FROM %table% WHERE id='local'"))[0][0].name, "Tenant moved separately");
  assert.deepEqual(
    (await run("messaging", "devices", "SELECT id FROM %table% ORDER BY id"))[0].map((row) => row.id),
    ["assigned", "assigned2", "new"],
  );
  const retried = await reverseShared(sqlite, configs, baseline, { dryRun: false });
  assert.equal(retried.alreadyApplied, true);
  assert.deepEqual(retried.changedTables, []);
});

test("reverse sync rolls back preceding schemas when the last table fails MySQL collation", options, async (t) => {
  const { sqlite, configs, baseline, run } = await setup(t);
  sqlite.exec(`
    UPDATE users SET name='Unsafe to commit alone';
    INSERT INTO assets VALUES ('asset2','cote'),('asset3','côté');
  `);
  await assert.rejects(reverseShared(sqlite, configs, baseline, { dryRun: false }), { code: "ER_DUP_ENTRY" });
  assert.equal((await run("membership", "users", "SELECT name FROM %table%"))[0][0].name, "Old account");
  assert.equal((await run("commons", "assets", "SELECT name FROM %table%"))[0][0].name, "Old asset");
  assert.equal(sqlite.isTransaction, false);
});

test("reverse sync verifies values MySQL can silently canonicalize before commit", options, async (t) => {
  const { sqlite, configs, baseline, run } = await setup(t);
  await run("commons", "assets", "ALTER TABLE %table% MODIFY name CHAR(90)");
  baseline.tables.find(({ name }) => name === "assets").columns[1].kind = "char";
  sqlite.exec("UPDATE users SET name='Changed'; UPDATE assets SET name='Trailing space '");
  await assert.rejects(reverseShared(sqlite, configs, baseline, { dryRun: false }), /round-trip rows differ/);
  assert.equal((await run("membership", "users", "SELECT name FROM %table%"))[0][0].name, "Old account");
  assert.equal((await run("commons", "assets", "SELECT name FROM %table%"))[0][0].name, "Old asset");

});

test("reverse sync rejects destination drift, triggers, and multiple endpoints", options, async (t) => {
  const { sqlite, configs, baseline, run } = await setup(t);
  sqlite.exec("UPDATE users SET name='Changed'");
  await run("commons", "assets", "UPDATE %table% SET name='Independent writer'");
  await assert.rejects(reverseShared(sqlite, configs, baseline), /MySQL changed after the baseline in commons.assets/);
  await assert.rejects(reverseShared(sqlite, configs, baseline, { dryRun: false }), /MySQL changed after the baseline/);
  assert.equal((await run("membership", "users", "SELECT name FROM %table%"))[0][0].name, "Old account");
  await run("commons", "assets", "UPDATE %table% SET name='Old asset'");
  const dbName = configs.commons.database;
  await run("commons", "assets", "CREATE TRIGGER `" + dbName + "`.touch_asset BEFORE INSERT ON %table% FOR EACH ROW SET NEW.name='trigger'");
  await assert.rejects(reverseShared(sqlite, configs, baseline), /has triggers or foreign keys for commons.assets/);
  configs.commons.host = "other.invalid";
  await assert.rejects(reverseShared(sqlite, configs, baseline, { dryRun: false }), /requires one MySQL endpoint/);
});

test("reverse sync holds every scoped account's changes until the last schema validates", options, async (t) => {
  const { sqlite, configs, baseline, run } = await setup(t, { scopedAccounts: true });
  sqlite.exec(`
    UPDATE users SET name='Unsafe to commit alone';
    INSERT INTO assets VALUES ('asset2','cote'),('asset3','côté');
  `);
  await assert.rejects(reverseShared(sqlite, configs, baseline), /MySQL column definitions differ/);
  await assert.rejects(
    reverseShared(sqlite, configs, baseline, { dryRun: false, perSchema: true }),
    { code: "ER_DUP_ENTRY" },
  );
  assert.equal((await run("membership", "users", "SELECT name FROM %table%"))[0][0].name, "Old account");
  assert.equal((await run("commons", "assets", "SELECT name FROM %table%"))[0][0].name, "Old asset");

  // The account for a schema outside the restore can see incoming foreign
  // keys that the restored schema's account cannot.
  const commons = configs.commons.database;
  await run("attendance", "assetUsage", `CREATE TABLE %table% (assetId VARCHAR(32),
    FOREIGN KEY(assetId) REFERENCES \`${commons}\`.assets(id) ON DELETE CASCADE) ENGINE=InnoDB`);
  const commonsOnly = { ...baseline, tables: baseline.tables.filter((table) => table.module === "commons") };
  await assert.rejects(
    reverseShared(sqlite, configs, commonsOnly, { dryRun: false, perSchema: true }),
    /has triggers or foreign keys for commons.assets/,
  );
});

test("fenced recovery resumes an ambiguous commit across scoped accounts and checks attached SQLite", options, async (t) => {
  const { sqlite, file, configs, baseline, run } = await setup(t, { scopedAccounts: true });
  const attachedFile = file + ".verses";
  sqlite.prepare("ATTACH DATABASE ? AS verses").run(attachedFile);
  sqlite.exec("CREATE TABLE verses.globalContent(id TEXT, name TEXT)");
  baseline.tables.find(({ name }) => name === "globalContent").sqliteSchema = "verses";
  const attachedBaseline = captureReverseBaseline(sqlite, baseline.tables);
  assert.deepEqual(attachedBaseline, baseline);
  sqlite.exec(`
    UPDATE users SET name='Restored account';
    UPDATE demoOwnedRoutes SET routeKey='restored';
    INSERT INTO globalAttendance VALUES ('restored','Attendance from SQLite');
    INSERT INTO verses.globalContent VALUES ('restored','Content from attached SQLite');
    INSERT INTO assets VALUES ('asset2','New asset');
  `);

  const otherWriter = new DatabaseSync(attachedFile, { timeout: 0 });
  t.after(() => otherWriter.close());
  const connect = mysql.createConnection;
  const mock = t.mock.method(mysql, "createConnection", async (config) => {
    const db = await connect(config);
    if (config.user === configs.attendance.user) {
      const commit = db.commit.bind(db);
      db.commit = async () => {
        await commit();
        throw new Error("Fixture lost the acknowledgement");
      };
    }
    return db;
  });
  const apply = { dryRun: false, perSchema: true };
  const interrupted = reverseShared(sqlite, configs, baseline, apply);
  assert.throws(() => otherWriter.exec("UPDATE globalContent SET name='concurrent'"), (error) => error.errcode === 5);
  await assert.rejects(interrupted, {
    code: "REVERSE_COMMIT_UNCERTAIN",
    committedSchemas: [configs.membership.database],
    uncertainSchemas: [configs.attendance.database],
  });
  mock.mock.restore();
  assert.equal((await run("membership", "users", "SELECT name FROM %table%"))[0][0].name, "Restored account");
  assert.equal((await run("attendance", "globalAttendance", "SELECT name FROM %table%"))[0].length, 1);
  assert.equal((await run("content", "globalContent", "SELECT name FROM %table%"))[0].length, 0);
  assert.equal((await run("commons", "assets", "SELECT name FROM %table%"))[0].length, 1);

  await run("membership", "users", "UPDATE %table% SET name='Old account'");
  await assert.rejects(reverseShared(sqlite, configs, baseline, apply), /MySQL changed after the baseline in membership.demoOwnedRoutes/);
  await run("membership", "users", "UPDATE %table% SET name='Restored account'");
  await run("commons", "assets", "UPDATE %table% SET name='Out of band'");
  await assert.rejects(reverseShared(sqlite, configs, baseline, apply), /MySQL changed after the baseline in commons.assets/);
  await run("commons", "assets", "UPDATE %table% SET name='Old asset'");

  const preview = await reverseShared(sqlite, configs, baseline, { perSchema: true });
  const resumed = await reverseShared(sqlite, configs, baseline, apply);
  assert.deepEqual(resumed.changedTables, ["content.globalContent", "commons.assets"]);
  assert.deepEqual(resumed.changedTables, preview.changedTables);
  const verified = await reverseShared(sqlite, configs, baseline, { perSchema: true });
  assert.equal(verified.alreadyApplied, true);
  assert.deepEqual(verified.changedTables, []);
});
