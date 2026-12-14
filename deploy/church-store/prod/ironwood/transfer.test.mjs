import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import mysql from "mysql2/promise";
import { church, createIronwoodTransfer } from "./transfer.mjs";

const modules = ["membership", "attendance", "doing", "giving", "content", "messaging"];
const env = process.env.MEMBERSHIP_CONNECTION_STRING;
const neighbor = church.toLowerCase();
const tableName = "settings";
const rowId = "IRONROW0001";
const layout = modules.map((module) => ({
  module,
  name: tableName,
  columns: [
    { name: "id", kind: "varchar", required: true, pk: true, def: null },
    { name: "churchId", kind: "char", required: true, pk: false, def: null },
    { name: "name", kind: "varchar", required: true, pk: false, def: null },
  ],
  indexes: [{ unique: false, columns: ["churchId"] }],
}));

test("Ironwood transfer verifies legacy rows, rolls back conflicts and resumes partial commits", { skip: !env }, async () => {
  const url = new URL(env);
  assert.ok(["127.0.0.1", "localhost"].includes(url.hostname));
  const admin = await mysql.createConnection(env);
  const dir = mkdtempSync(join(tmpdir(), "ironwood-transfer-test-"));
  const baselinePath = join(dir, "baseline.sqlite");
  const currentPath = join(dir, "current.sqlite");
  const suffix = "irtest" + randomBytes(6).toString("hex");
  const schema = (module) => module + "_" + suffix;
  const table = (module, name = tableName) => schema(module) + "." + name;
  const accounts = [];
  const schemas = [];
  const urls = {};
  let failCommit;
  let calls = [];
  const transfer = createIronwoodTransfer(async (options) => {
    assert.equal(options.ssl.rejectUnauthorized, true);
    assert.equal(options.ssl.verifyIdentity, true);
    assert.equal(options.host, url.hostname);
    calls.push(options.database);
    const db = await mysql.createConnection({ ...options, ssl: undefined });
    if (options.database === failCommit) {
      db.commit = async () => { throw new Error("Interrupted commit"); };
    }
    return db;
  });

  async function activeName(module) {
    const [rows] = await admin.execute("SELECT name FROM " + table(module) + " WHERE id=?", [rowId]);
    return rows[0]?.name;
  }

  async function assignment() {
    const [rows] = await admin.execute("SELECT engine FROM " + table("membership", "demoChurchStorage") + " WHERE churchId=?", [church]);
    return rows[0]?.engine;
  }

  function publish(engine) {
    return async (db) => {
      await db.execute("UPDATE demoChurchStorage SET engine=? WHERE churchId=?", [engine, church]);
    };
  }

  try {
    for (const module of modules) {
      const database = schema(module);
      const username = module.slice(0, 3) + suffix;
      const account = "'" + username + "'@'%'";
      await admin.query("CREATE DATABASE " + database);
      schemas.push(database);
      await admin.query("CREATE USER " + account + " IDENTIFIED BY 'loopback-ironwood-test'");
      accounts.push(account);
      await admin.query("GRANT SELECT, INSERT, UPDATE, DELETE ON " + database + ".* TO " + account);
      const moduleUrl = new URL(url);
      moduleUrl.username = username;
      moduleUrl.password = "loopback-ironwood-test";
      moduleUrl.pathname = "/" + database;
      urls[module] = moduleUrl.toString();
      await admin.query("CREATE TABLE " + table(module) + " (id VARCHAR(11) PRIMARY KEY, " +
        "churchId CHAR(11) CHARACTER SET ascii COLLATE ascii_general_ci NOT NULL, " +
        "name VARCHAR(40) NOT NULL, INDEX church_index(churchId)) ENGINE=InnoDB");
      await admin.execute("INSERT INTO " + table(module) + " VALUES (?, ?, 'initial'), ('NBR00000001', ?, 'neighbor')", [rowId, church, neighbor]);
    }
    const placement = table("membership", "demoChurchStorage");
    const notes = table("doing", "notes");
    const backup = table("giving", "donationsBackup");
    await admin.query("CREATE TABLE " + placement + " (churchId CHAR(11) PRIMARY KEY, engine VARCHAR(8) NOT NULL)");
    await admin.execute("INSERT INTO " + placement + " VALUES (?, 'mysql')", [church]);
    for (const name of [notes, backup]) {
      await admin.query("CREATE TABLE " + name + " (churchId CHAR(11) NOT NULL, name VARCHAR(40))");
      await admin.execute("INSERT INTO " + name + " VALUES (?, 'retained')", [church]);
    }

    const opts = { urls, layout, retainedNotes: 1 };
    const exportOpts = { ...opts, path: baselinePath };
    await assert.rejects(transfer.exportIronwood({ ...exportOpts, retainedNotes: 0 }), /Unexpected Ironwood doing.notes count/);
    assert.equal(existsSync(baselinePath), false);
    const unknown = table("giving", "unknownBackup");
    await admin.query("CREATE TABLE " + unknown + " (churchId CHAR(11) NOT NULL)");
    await assert.rejects(transfer.exportIronwood(exportOpts), /Unreviewed production table/);
    await admin.query("DROP TABLE " + unknown);
    calls = [];
    assert.deepEqual(await transfer.exportIronwood(exportOpts), { rows: 6, tables: 6 });
    assert.equal(calls.length, 6);
    assert.deepEqual(await transfer.verifyIronwood(exportOpts), { rows: 6, tables: 6 });
    await admin.execute("INSERT INTO " + notes + " VALUES (?, 'unexpected')", [church]);
    await assert.rejects(transfer.verifyIronwood(exportOpts), /Unexpected Ironwood doing.notes count/);
    await admin.execute("DELETE FROM " + notes + " WHERE churchId=? AND name='unexpected'", [church]);
    copyFileSync(baselinePath, currentPath);
    const sqlite = new DatabaseSync(currentPath);
    try {
      assert.equal(sqlite.prepare("PRAGMA journal_mode").get().journal_mode, "delete");
      sqlite.exec("UPDATE membership_settings SET name='updated'; DELETE FROM doing_settings;");
      sqlite.prepare("INSERT INTO giving_settings VALUES ('IRONROW0002', ?, 'new')").run(church);
    } finally {
      sqlite.close();
    }

    await admin.execute("UPDATE " + table("messaging") + " SET name='unexpected' WHERE id=?", [rowId]);
    const retirement = { ...opts, baselinePath, publish: publish("sqlite") };
    await assert.rejects(transfer.retireIronwood(retirement), /Row content mismatch in messaging.settings/);
    await assert.rejects(transfer.reconcileIronwood({ ...opts, baselinePath, currentPath }), /Row content mismatch in messaging.settings/);
    assert.equal(await activeName("membership"), "initial");
    await admin.execute("UPDATE " + table("messaging") + " SET name='initial' WHERE id=?", [rowId]);
    await assert.rejects(transfer.retireIronwood({ ...retirement, publish: async (db) => {
      await publish("sqlite")(db);
      throw new Error("publication failed");
    } }), /Ironwood placement publication failed/);
    assert.equal(await assignment(), "mysql");
    assert.equal(await activeName("attendance"), "initial");

    failCommit = schema("doing");
    await assert.rejects(transfer.retireIronwood(retirement), /Interrupted commit/);
    assert.equal(await activeName("attendance"), undefined);
    assert.equal(await activeName("doing"), "initial");
    assert.equal(await assignment(), "mysql");
    failCommit = undefined;
    assert.deepEqual(await transfer.retireIronwood(retirement), { rows: 6, tables: 6 });
    assert.deepEqual(await transfer.retireIronwood(retirement), { rows: 6, tables: 6 });
    assert.equal(await assignment(), "sqlite");
    for (const module of modules) assert.equal(await activeName(module), undefined);

    const restoration = { ...opts, currentPath, publish: publish("mysql") };
    failCommit = schema("doing");
    await assert.rejects(transfer.restoreIronwood(restoration), /Interrupted commit/);
    assert.equal(await activeName("attendance"), "initial");
    assert.equal(await activeName("membership"), undefined);
    assert.equal(await assignment(), "sqlite");
    failCommit = undefined;
    assert.deepEqual(await transfer.restoreIronwood(restoration), { rows: 6, tables: 6 });
    assert.deepEqual(await transfer.restoreIronwood(restoration), { rows: 6, tables: 6 });
    assert.equal(await assignment(), "mysql");
    assert.equal(await activeName("membership"), "updated");
    assert.equal(await activeName("doing"), undefined);
    assert.deepEqual(await transfer.verifyIronwood({ ...opts, path: currentPath }), { rows: 6, tables: 6 });

    const reconcile = { ...opts, baselinePath: currentPath, currentPath: baselinePath };
    assert.deepEqual(await transfer.reconcileIronwood(reconcile), {
      rows: 6, tables: 6, inserted: 1, updated: 1, deleted: 1,
    });
    assert.deepEqual(await transfer.reconcileIronwood(reconcile), {
      rows: 6, tables: 6, inserted: 0, updated: 0, deleted: 0,
    });
    const sharedUrls = Object.fromEntries(modules.map((module) => {
      const moduleUrl = new URL(url);
      moduleUrl.pathname = "/" + schema(module);
      return [module, moduleUrl.toString()];
    }));
    calls = [];
    assert.deepEqual(await transfer.verifyIronwood({ ...exportOpts, urls: sharedUrls }), { rows: 6, tables: 6 });
    assert.deepEqual(calls, [schema("membership")]);
    const [directory] = await admin.query("SELECT name FROM " + notes + " UNION ALL SELECT name FROM " + backup);
    assert.deepEqual(directory, [{ name: "retained" }, { name: "retained" }]);
    for (const module of modules) {
      const [neighborRows] = await admin.execute("SELECT churchId, name FROM " + table(module) + " WHERE id='NBR00000001'");
      assert.deepEqual(neighborRows, [{ churchId: neighbor, name: "neighbor" }]);
    }
  } finally {
    try {
      for (const account of accounts) await admin.query("DROP USER " + account);
      for (const database of schemas) await admin.query("DROP DATABASE " + database);
    } finally {
      await admin.end();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});
