import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import mysql from "mysql2/promise";
import lifecycle from "../../deploy/church-store/lifecycle.cjs";

const modules = ["membership", "attendance", "doing", "giving", "content", "messaging"];
const church = "CHU00000001";
const neighbor = church.toLowerCase();
const id = "ROW00000001";
const connectionString = process.env.MEMBERSHIP_CONNECTION_STRING;

test(
  "verified per-church transfer, including reordered SQLite upgrades and rollback",
  { skip: !connectionString },
  async () => {
    const connectionUrl = new URL(connectionString);
    assert.equal(connectionUrl.protocol, "mysql:");
    assert.ok(["localhost", "127.0.0.1"].includes(connectionUrl.hostname), "Use a disposable loopback MySQL server");
    const scratch = "trtest" + randomBytes(5).toString("hex");
    const db = await mysql.createConnection(connectionString);
    const directory = mkdtempSync(join(tmpdir(), "church-transfer-test-"));
    const created = [];
    const env = { ...process.env };
    const file = join(directory, church + ".sqlite");
    const legacyFile = join(directory, "legacy.sqlite");
    const table = (module, name = "settings") => module + "_" + scratch + "." + name;
    const layoutPath = join(directory, "layout.json");
    const upgradePath = join(directory, "upgrade.json");

    function run(args, failure) {
      const result = spawnSync(process.execPath, args, { env, encoding: "utf8" });
      if (result.error) throw result.error;
      if (failure) {
        assert.equal(result.status, 1);
        assert.match(result.stderr, failure);
      } else {
        assert.equal(result.status, 0, result.stderr);
      }
      return result.stdout;
    }

    function transfer(direction, extra = [], failure, snapshot = file) {
      return run(
        ["tools/church-store/transfer.mjs", direction, "--church", church, "--sqlite", snapshot, ...extra],
        failure,
      );
    }

    const restoreArgs = ["--scratch-suffix", scratch];
    const exportArgs = ["--layout", layoutPath];
    const verify = () => assert.match(transfer("verify"), /Verified 7 rows across 7 tables/);

    try {
      for (const module of modules) {
        const schema = module + "_" + scratch;
        await db.query("CREATE DATABASE " + schema + " CHARACTER SET utf8mb4");
        created.push(schema);
        const url = new URL(connectionUrl);
        url.pathname = "/" + schema;
        env[module.toUpperCase() + "_CONNECTION_STRING"] = url.toString();
        await db.query(`CREATE TABLE ${table(module)} (
        id VARCHAR(11) PRIMARY KEY, churchId CHAR(11) CHARACTER SET ascii COLLATE ascii_general_ci NOT NULL,
        name VARCHAR(40) NOT NULL, INDEX church_index (churchId)
      )`);
        await db.execute("INSERT INTO " + table(module) + " VALUES (?, ?, ?), (?, ?, ?)", [
          id,
          church,
          "initial",
          "ROW00000002",
          neighbor,
          "neighbor",
        ]);
      }
      const values = table("membership", "transferValues");
      await db.query(`CREATE TABLE ${values} (
      id VARCHAR(11) PRIMARY KEY, churchId CHAR(11) NOT NULL,
      cents DECIMAL(10,2) NOT NULL, wide BIGINT NOT NULL, flags BIT(9) NOT NULL,
      enabled BIT(1) NOT NULL, disabled BIT(1) NOT NULL,
      bytes VARBINARY(20) NOT NULL, data JSON NOT NULL, occurred DATETIME(6) NOT NULL,
      offsetTime TIME(6) NOT NULL, rate FLOAT NOT NULL, note VARCHAR(255), eventDay DATE
    )`);
      const payload = Buffer.from([0, 127, 128, 255, 0]);
      await db.execute(
        "INSERT INTO " + values + " VALUES (?, ?, ?, ?, CAST(? AS UNSIGNED), 1, 0, ?, ?, ?, ?, ?, ?, NULL)",
        [
          id,
          church,
          "12345678.90",
          "9223372036854775807",
          "257",
          payload,
          '{"z":9223372036854775807,"a":[true,null,0.000001]}',
          "2026-12-13 00:00:00.000001",
          "-02:30:00.000001",
          0.1,
          "fixture\x00é😀",
        ],
      );
      const shared = table("membership", "demoChurchStorage");
      await db.query("CREATE TABLE " + shared + " (churchId CHAR(11) PRIMARY KEY, engine VARCHAR(20) NOT NULL)");
      await db.execute("INSERT INTO " + shared + " VALUES (?, 'fixture')", [church]);

      run(["--import", "tsx", "tools/church-store/layout.ts", "--out", layoutPath]);
      assert.match(transfer("to-sqlite", exportArgs), /Verified 7 rows across 7 tables/);
      const inode = statSync(file).ino;
      assert.match(transfer("to-sqlite", exportArgs), /Verified 7 rows across 7 tables/);
      assert.equal(statSync(file).ino, inode);
      verify();

      const legacy = new DatabaseSync(legacyFile);
      try {
        const layout = JSON.parse(readFileSync(layoutPath, "utf8"));
        legacy.exec("CREATE TABLE manifest (church TEXT PRIMARY KEY, layout TEXT NOT NULL)");
        legacy.prepare("INSERT INTO manifest VALUES (?,?)").run(church, JSON.stringify(layout));
        lifecycle.createTables(legacy, church, layout, 1);
        lifecycle.initializeSchema(legacy, lifecycle.schemaMigrations.slice(0, 1));
        legacy.prepare("ATTACH DATABASE ? AS source").run(file);
        for (const { module, name } of layout) {
          const from = lifecycle.physical(module, name);
          const to = lifecycle.physical(module, name, 1);
          legacy.exec(`INSERT INTO "${to}" SELECT * FROM source."${from}"`);
        }
        assert.equal(lifecycle.verify(legacy, church).physicalVersion, 1);
      } finally {
        legacy.close();
      }
      assert.match(transfer("verify", [], undefined, legacyFile), /Verified 7 rows across 7 tables/);
      await db.execute("DELETE FROM " + values + " WHERE id=?", [id]);
      assert.match(transfer("to-mysql", restoreArgs, undefined, legacyFile), /Verified 7 rows across 7 tables/);
      verify();

      const sqlite = new DatabaseSync(file);
      try {
        assert.equal(sqlite.prepare("PRAGMA page_size").get().page_size, 2048);
        assert.equal(sqlite.prepare("PRAGMA user_version").get().user_version, lifecycle.schemaMigrations.length);
        assert.equal(lifecycle.verify(sqlite, church).physicalVersion, lifecycle.schemaMigrations.length);
        assert.equal(
          sqlite.prepare("SELECT count(*) AS n FROM schema_migrations").get().n,
          lifecycle.schemaMigrations.length,
        );
        const stmt = sqlite.prepare(
          "SELECT flags, enabled, disabled, wide, bytes, offsetTime, note FROM membership_transferValues",
        );
        stmt.setReadBigInts(true);
        const row = stmt.get();
        assert.equal(row.flags, 257n);
        assert.equal(row.enabled, 1n);
        assert.equal(row.disabled, 0n);
        assert.equal(row.wide, 9223372036854775807n);
        assert.deepEqual(Buffer.from(row.bytes), payload);
        assert.equal(row.offsetTime, "-02:30:00.000001");
        assert.equal(row.note, "fixture\x00é😀");
        sqlite.prepare("UPDATE membership_settings SET name='updated'").run();
        sqlite.exec("UPDATE membership_transferValues SET offsetTime='21:40', eventDay='2026-12-13 14:00:00'");
      } finally {
        sqlite.close();
      }
      transfer("to-sqlite", exportArgs, /Row content mismatch/);
      transfer("to-mysql", ["--scratch-suffix", scratch + "wrong"], /explicitly named scratch schemas/);
      run(
        ["tools/church-store/transfer.mjs", "to-mysql", "--church", neighbor, "--sqlite", file, ...restoreArgs],
        /manifest church mismatch/,
      );
      await db.execute("UPDATE " + table("messaging") + " SET churchId=? WHERE id=?", [neighbor, id]);
      transfer("to-mysql", restoreArgs, /ER_DUP_ENTRY/);
      const [previous] = await db.execute("SELECT name FROM " + table("membership") + " WHERE id=?", [id]);
      assert.equal(previous[0].name, "initial");
      const [control] = await db.execute("SELECT churchId FROM " + table("messaging") + " WHERE id=?", [id]);
      assert.equal(control[0].churchId, neighbor);
      await db.execute("UPDATE " + table("messaging") + " SET churchId=? WHERE id=?", [church, id]);

      const inaccurate = new DatabaseSync(file);
      try {
        inaccurate.prepare("UPDATE membership_transferValues SET cents=123.456").run();
        transfer("to-mysql", restoreArgs, /Row content mismatch in membership\.transferValues/);
        const [unrounded] = await db.execute("SELECT cents FROM " + values + " WHERE id=?", [id]);
        assert.equal(unrounded[0].cents, "12345678.90");
        inaccurate.prepare("UPDATE membership_transferValues SET cents=12345678.90").run();
      } finally {
        inaccurate.close();
      }

      await db.query("ALTER TABLE " + table("membership") + " ADD COLUMN added VARCHAR(11) NULL AFTER id");
      run(["--import", "tsx", "tools/church-store/layout.ts", "--out", upgradePath]);
      const desired = JSON.parse(readFileSync(upgradePath, "utf8"));
      assert.ok(await lifecycle.migrate(file, church, desired, join(directory, "backups")));
      const upgraded = new DatabaseSync(file);
      try {
        const { layout, version } = lifecycle.verify(upgraded, church);
        const membershipSettings = (t) => t.module === "membership" && t.name === "settings";
        assert.equal(desired.find(membershipSettings).columns[1].name, "added");
        assert.equal(layout.find(membershipSettings).columns.at(-1).name, "added");
        // A layout-only addition changes the manifest, without inventing a new numbered conversion.
        assert.equal(version, lifecycle.schemaMigrations.length);
        assert.equal(lifecycle.planUpgrade(church, layout, desired), null);
        assert.equal(upgraded.prepare("SELECT count(*) AS n FROM schema_migrations").get().n, version);
        upgraded.prepare("UPDATE membership_settings SET added='new value'").run();
      } finally {
        upgraded.close();
      }
      transfer("to-mysql", restoreArgs);
      transfer("to-mysql", restoreArgs);
      verify();
      assert.match(transfer("to-sqlite", ["--layout", upgradePath]), /Verified 7 rows across 7 tables/);
      assert.equal(statSync(file).ino, inode);
      const [updated] = await db.execute("SELECT name, added FROM " + table("membership") + " WHERE id=?", [id]);
      assert.deepEqual(updated[0], { name: "updated", added: "new value" });
      const [neighbors] = await db.execute("SELECT name FROM " + table("membership") + " WHERE id='ROW00000002'");
      assert.equal(neighbors[0].name, "neighbor");
      const [assignments] = await db.query("SELECT engine FROM " + shared);
      assert.equal(assignments[0].engine, "fixture");

      env.STORE_DIR = join(directory, "worker");
      mkdirSync(env.STORE_DIR);
      run([
        "--input-type=module",
        "--eval",
        `
      import { readFileSync } from "node:fs";
      import store from "./deploy/church-store/store.cjs";
      const [, layoutPath, church] = process.argv;
      const layout = JSON.parse(readFileSync(layoutPath, "utf8"));
      const result = await store.execute({ op: "create", church, layout });
      if (!result.ok || result.church !== church) process.exitCode = 1;
    `,
        upgradePath,
        church,
      ]);
      const workerFile = join(env.STORE_DIR, church + ".sqlite");
      const cleared = run([
        "tools/church-store/transfer.mjs",
        "to-mysql",
        "--church",
        church,
        "--sqlite",
        workerFile,
        ...restoreArgs,
      ]);
      assert.match(cleared, /Verified 0 rows across 7 tables/);
      const [survivors] = await db.query("SELECT churchId FROM " + table("membership"));
      assert.deepEqual(
        survivors.map((row) => row.churchId),
        [neighbor],
      );
    } finally {
      try {
        for (const schema of created) await db.query("DROP DATABASE " + schema);
      } finally {
        await db.end();
        rmSync(directory, { recursive: true, force: true });
      }
    }
  },
);
