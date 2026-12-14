const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { mkdirSync, mkdtempSync, readFileSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const test = require("node:test");
const { createTables, physical } = require("./lifecycle.cjs");
const { checkReceipt, run } = require("./replacement-check.cjs");

const church = "DRL00000001";
const timeId = "DRL00000002";
const rolePermissionId = "DRL00000003";
const memberPermissionId = "DRL00000004";
const key = `churches/${church}/20261213T010203.000Z-drill-00000000-0000-4000-8000-000000000001.sqlite`;
const ids = { church, key, timeId, rolePermissionId, memberPermissionId };
const release = "a".repeat(64);
const layout = [
  { module: "attendance", name: "serviceTimes", fields: ["name"] },
  { module: "membership", name: "rolePermissions", fields: ["apiName", "contentType", "action"] },
  { module: "membership", name: "memberPermissions", fields: ["contentType", "action"] },
  { module: "doing", name: "settings", fields: ["name"] },
  { module: "membership", name: "settings", fields: ["name"] },
].map(({ module, name, fields }) => ({
  module,
  name,
  columns: ["id", "churchId", ...fields].map((name) => ({ name, kind: "varchar", pk: name === "id", required: 1, def: null })),
  indexes: [],
}));

function makeSnapshot(path, roleAction = "View") {
  const sqlite = new DatabaseSync(path);
  try {
    sqlite.exec("CREATE TABLE manifest (church TEXT PRIMARY KEY, layout TEXT NOT NULL)");
    sqlite.prepare("INSERT INTO manifest VALUES (?,?)").run(church, JSON.stringify(layout));
    createTables(sqlite, church, layout, 1);
    sqlite.exec("PRAGMA user_version=1");
    const insert = (i, ...values) => {
      sqlite.prepare(
        "INSERT INTO " + physical(layout[i].module, layout[i].name, 1) + " VALUES (" + values.map(() => "?").join(",") + ")",
      ).run(...values);
    };
    insert(0, timeId, church, "Sunday 9 AM (SQLite update)");
    insert(1, rolePermissionId, church, "AttendanceApi", "Services", roleAction);
    insert(2, memberPermissionId, church, "form", "edit");
    insert(3, "DRL00000005", church, "Different table with the same logical name");
  } finally {
    sqlite.close();
  }
  return { ...ids, sha256: createHash("sha256").update(readFileSync(path)).digest("hex") };
}

test("validates the frozen synthetic fixture receipt", () => {
  assert.deepEqual(checkReceipt({ ...ids, sha256: release }), { ...ids, sha256: release });
  assert.throws(() => checkReceipt({ ...ids, sha256: release, church: "CHU00000001" }), /disposable drill church/);
  assert.throws(() => checkReceipt({ ...ids, sha256: release, key: key.replace("drill-", "periodic-") }), /snapshot key/);
  assert.throws(() => checkReceipt({ ...ids, sha256: release, rolePermissionId: timeId }), /row identifiers/);
});

test("restores the frozen snapshot on a blank disk and checks all rows and a new write across worker restarts", async () => {
  const temp = mkdtempSync(join(tmpdir(), "church-replacement-test-"));
  try {
    const source = join(temp, "snapshot.sqlite");
    const root = join(temp, "replacement");
    mkdirSync(root);
    const receipt = makeSnapshot(source);
    await assert.rejects(run({ ...receipt, sha256: release }, source, root, release), /S3 snapshot checksum/);
    const stale = join(temp, "stale.sqlite");
    const staleReceipt = makeSnapshot(stale, "Edit");
    await assert.rejects(run(staleReceipt, stale, root, release), /SQLite role permission change/);
    const trial = await run(receipt, source, root, release);
    assert.deepEqual(trial, {
      ok: true, restored: true, restart: true, writePersisted: true, release, church, sha256: receipt.sha256,
      tables: 5, rows: 4,
    });
    await assert.rejects(run(receipt, source, root, release), /disk must be empty/);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
