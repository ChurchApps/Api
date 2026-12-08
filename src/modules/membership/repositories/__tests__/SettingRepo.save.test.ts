import "reflect-metadata";
import assert from "node:assert/strict";
import { after, beforeEach, describe, it, mock } from "node:test";
import fs from "fs";
import path from "path";
import { Kysely, MysqlDialect, sql } from "kysely";
import { createPool } from "mysql2";

// Issue #1092: a settings POST without an id (e.g. B1Admin saving before its
// initial load finished) inserted a second row for the same church + keyName,
// and the public settings endpoint then returned whichever row came back last.

const db = buildDb();
let idCounter = 0;

mock.module("../../db/index.js", { exports: { getDb: () => db } });
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: { shortId: () => "tst1092_" + (++idCounter) } } });

const { SettingRepo } = await import("../SettingRepo.js");

const CHURCH_ID = "tst1092";

describe("SettingRepo.save without an id", () => {
  beforeEach(cleanup);

  after(async () => {
    await cleanup();
    await db.destroy();
  });

  it("updates the existing row for the church and key instead of adding a duplicate", async () => {
    const repo = new SettingRepo();
    const first = await repo.save({ churchId: CHURCH_ID, keyName: "directoryVisibility", value: "Everyone", public: 1 });
    const second = await repo.save({ churchId: CHURCH_ID, keyName: "directoryVisibility", value: "Staff", public: 1 });

    const rows = await repo.loadAll(CHURCH_ID);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].value, "Staff");
    assert.equal(second.id, first.id);
  });

  it("still creates separate rows for different keys and churches", async () => {
    const repo = new SettingRepo();
    await repo.save({ churchId: CHURCH_ID, keyName: "directoryVisibility", value: "Everyone", public: 1 });
    await repo.save({ churchId: CHURCH_ID, keyName: "phoneVisibility", value: "members", public: 1 });
    await repo.save({ churchId: CHURCH_ID + "b", keyName: "directoryVisibility", value: "Staff", public: 1 });

    assert.equal((await repo.loadAll(CHURCH_ID)).length, 2);
    assert.equal((await repo.loadAll(CHURCH_ID + "b")).length, 1);
  });

  it("rejects a second row for the same church and key at the database", async () => {
    await sql`INSERT INTO settings (id, churchId, keyName, value, public) VALUES ('aaaaaaaaaaa', ${CHURCH_ID}, 'directoryVisibility', 'Regular Attendees', 1)`.execute(db);
    await assert.rejects(sql`INSERT INTO settings (id, churchId, keyName, value, public) VALUES ('bbbbbbbbbbb', ${CHURCH_ID}, 'directoryVisibility', 'Members', 1)`.execute(db), { message: /duplicate entry/i });
  });

  it("public settings keep the lowest-id duplicate so Regular Attendees is not overwritten by Members", async () => {
    const repo = new SettingRepo();
    await sql`INSERT INTO settings (id, churchId, keyName, value, public) VALUES ('aaaaaaaaaaa', ${CHURCH_ID}, 'directoryVisibility', 'Regular Attendees', 1)`.execute(db);
    try {
      await sql`INSERT INTO settings (id, churchId, keyName, value, public) VALUES
        ('bbbbbbbbbbb', ${CHURCH_ID}, 'directoryVisibility', 'Members', 1),
        ('ccccccccccc', ${CHURCH_ID}, 'directoryVisibility', 'Members', 1)`.execute(db);
    } catch (err) {
      assert.equal(/duplicate entry/i.test(err instanceof Error ? err.message : ""), true);
      return;
    }

    const publicRows = await repo.loadPublicSettings(CHURCH_ID);
    const visibility = publicRows.filter((s) => s.keyName === "directoryVisibility");
    assert.equal(visibility.length, 1);
    assert.equal(visibility[0].id, "aaaaaaaaaaa");
    assert.equal(visibility[0].value, "Regular Attendees");

    await repo.save({ id: "aaaaaaaaaaa", churchId: CHURCH_ID, keyName: "directoryVisibility", value: "Regular Attendees", public: 1 });
    const remaining = await sql<{ id: string; value: string }>`SELECT id, value FROM settings WHERE churchId = ${CHURCH_ID} AND keyName = 'directoryVisibility'`.execute(db);
    assert.deepEqual(remaining.rows, [{ id: "aaaaaaaaaaa", value: "Regular Attendees" }]);
  });

  it("insert reuses the existing church and key instead of adding a row", async () => {
    const repo = new SettingRepo();
    const first = await repo.save({ churchId: CHURCH_ID, keyName: "directoryVisibility", value: "Members", public: 1 });
    const second = await repo.insert({ churchId: CHURCH_ID, keyName: "directoryVisibility", value: "Regular Attendees", public: 1 });

    const rows = await repo.loadAll(CHURCH_ID);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, first.id);
    assert.equal(rows[0].value, "Regular Attendees");
    assert.equal(second.id, first.id);
  });
});

async function cleanup() {
  await sql`DELETE FROM settings WHERE churchId IN (${CHURCH_ID}, ${CHURCH_ID + "b"})`.execute(db);
}

function buildDb(): Kysely<never> {
  const url = new URL(membershipConnectionString());
  return new Kysely<never>({
    dialect: new MysqlDialect({
      pool: createPool({
        host: url.hostname,
        port: url.port ? parseInt(url.port, 10) : 3306,
        database: url.pathname.replace(/^\//, ""),
        user: decodeURIComponent(url.username),
        password: decodeURIComponent(url.password),
        connectionLimit: 2
      })
    })
  });
}

function membershipConnectionString() {
  if (process.env.MEMBERSHIP_CONNECTION_STRING) return process.env.MEMBERSHIP_CONNECTION_STRING;
  const envFile = path.resolve(import.meta.dirname, "../../../../../.env");
  const match = fs.readFileSync(envFile, "utf8").match(/^MEMBERSHIP_CONNECTION_STRING=(.*)$/m);
  if (!match) throw new Error("MEMBERSHIP_CONNECTION_STRING not found in Api/.env");
  return match[1].trim();
}
