import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import mysql from "mysql2/promise";
import { execute } from "./batch.mjs";
import { cohorts, batches } from "./cohort.mjs";
import { modules, candidates } from "./inventory.mjs";
import { ensurePublicRegistry } from "../../registry.mjs";
const dbs = {},
  layout = JSON.parse(readFileSync(process.argv[2]));
const random = () => randomBytes(8).toString("base64url");
const id = process.argv[3] === "numeric" ? "12" : random().slice(0, 8),
  neighbor = random(),
  token = randomBytes(16).toString("hex");
const cutoff = process.argv[3] === "numeric" ? cohorts.month.cutoff : cohorts.week.cutoff;
const files = new Map();
const run = (step, items = [{ id }], scope = cutoff) =>
  execute({
    dbs,
    items,
    token,
    step,
    layout,
    drain: 0,
    cutoff: scope,
    upload: async (item, bytes) => files.set(item.id, bytes),
    download: async (item) => files.get(item.id),
  });
try {
  for (const module of modules) {
    const url = new URL(process.env[module.toUpperCase() + "_CONNECTION_STRING"]);
    assert(
      ["localhost", "127.0.0.1"].includes(url.hostname) &&
        new RegExp("^/" + module + "_(sqvalnewchurch|sqvalprodprep)$").test(url.pathname)
    );
    dbs[module] = await mysql.createConnection({
      uri: url.href,
      dateStrings: true,
      timezone: "Z",
      jsonStrings: true,
      supportBigNumbers: true,
      bigNumberStrings: true,
    });
  }
  assert.deepEqual(batches(["a", "b", "c", "d"], { a: 10, b: 20, c: 243472, d: 2 }, false), [["a", "b"], ["c"], ["d"]]);
  assert.deepEqual(
    batches(["a", "b", "c", "d", "e", "f"], {}, true).map((group) => group.length),
    [5, 1]
  );
  const m = dbs.membership;
  await m.query(
    "CREATE TABLE IF NOT EXISTS demoChurchStorage(churchId varchar(11) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,engine varchar(8) NOT NULL,assignedAt timestamp DEFAULT CURRENT_TIMESTAMP)"
  );
  await ensurePublicRegistry(m);
  for (const church of [id, neighbor]) {
    await m.query("INSERT INTO churches(id,name,registrationDate) VALUES (?,'Transfer fixture','2020-01-01')", [
      church,
    ]);
    await m.query("INSERT INTO roles(id,churchId,name) VALUES (?,?,'Fixture')", [random(), church]);
    await m.query("INSERT INTO people(id,churchId,displayName) VALUES (?,?,'Fixture')", [random(), church]);
    await dbs.attendance.query("INSERT INTO services(id,churchId,name) VALUES (?,?,'Fixture')", [random(), church]);
    await dbs.doing.query("INSERT INTO planTypes(id,churchId,name) VALUES (?,?,'Fixture')", [random(), church]);
  }
  // A registration or access at the boundary is recent. One second earlier
  // qualifies for the new cohort but must stay out of the original one.
  const eligible = async () => (await candidates(m, cutoff)).includes(neighbor);
  await m.query("UPDATE churches SET registrationDate=? WHERE id=?", [cutoff, neighbor]);
  assert.equal(await eligible(), false);
  await assert.rejects(run("pause", [{ id: neighbor }]), /church changed/);
  await m.query("UPDATE churches SET registrationDate=DATE_SUB(?, INTERVAL 1 SECOND) WHERE id=?", [cutoff, neighbor]);
  assert.equal((await candidates(m)).includes(neighbor), false);
  if (cutoff === cohorts.week.cutoff)
    assert.equal((await candidates(m, cohorts.month.cutoff)).includes(neighbor), false);
  assert.equal(await eligible(), true);
  await m.query("INSERT INTO userChurches(id,churchId,lastAccessed) VALUES (?,?,?)", [random(), neighbor, cutoff]);
  assert.equal(await eligible(), false);
  await assert.rejects(run("pause", [{ id: neighbor }]), /recent/);
  await m.query("UPDATE userChurches SET lastAccessed=DATE_SUB(?, INTERVAL 1 SECOND) WHERE churchId=?", [
    cutoff,
    neighbor,
  ]);
  assert.equal(await eligible(), true);
  await m.query("INSERT INTO accessLogs(id,churchId,loginTime) VALUES (?,?,?)", [random(), neighbor, cutoff]);
  assert.equal(await eligible(), false);
  await assert.rejects(run("pause", [{ id: neighbor }]), /recent/);
  const host = random() + ".example.invalid";
  for (const church of [id, neighbor])
    await m.query("INSERT INTO domains(id,churchId,domainName) VALUES (?,?,?)", [random(), church, host]);
  assert.deepEqual((await run("stage")).records, [{ id, hold: "domains.domainName" }]);
  assert.equal(files.has(id), false);
  assert.equal((await m.query("SELECT * FROM demoChurchStorage WHERE churchId=?", [id]))[0].length, 0);
  await m.query("DELETE FROM domains WHERE churchId IN (?) AND domainName=?", [[id, neighbor], host]);
  await m.query("INSERT INTO domains(id,churchId,domainName,siteId) VALUES ?", [
    [
      [random(), id, host, "one"],
      [random(), id, host, "two"],
    ],
  ]);
  assert.deepEqual((await run("stage")).records, [{ id, hold: "domain" }]);
  await m.query("UPDATE domains SET siteId='one' WHERE churchId=? AND domainName=?", [id, host]);
  const padded = random();
  await m.query("INSERT INTO domains(id,churchId,domainName,siteId) VALUES (?,?,?,?)", [padded, id, " " + host, "one"]);
  const { records } = await run("stage");
  assert.equal(records[0].rows, 7);
  const prior = [{ id, reuse: records[0].packed }];
  assert.deepEqual((await run("stage", prior)).records, records);
  await m.query("INSERT INTO accessLogs(id,churchId,loginTime) VALUES (?,?,NOW())", [random(), neighbor]);
  await assert.rejects(run("pause", [{ id: neighbor }]), /recent/);
  await run("pause");
  const lateLogin = random();
  await m.query("INSERT INTO accessLogs(id,churchId,loginTime) VALUES (?,?,NOW())", [lateLogin, id]);
  await assert.rejects(run("publish", records), /recent/);
  assert.equal((await m.query("SELECT id FROM people WHERE churchId=?", [id]))[0].length, 1);
  await m.query("DELETE FROM accessLogs WHERE id=? AND churchId=?", [lateLogin, id]);
  await m.query("UPDATE people SET displayName='Changed' WHERE churchId=?", [id]);
  await assert.rejects(run("publish", records), /source changed/);
  await run("cancel");
  assert.deepEqual((await run("stage", prior)).records, [
    { id, hold: "changed.membership.people", previous: { sha: records[0].sha, packed: records[0].packed } },
  ]);
  await assert.rejects(run("stage", [{ id, reuse: "bad" }]));
  const staged = await run("stage");
  await run("pause");
  await assert.rejects(run("publish", [{ ...staged.records[0], packed: "bad" }]));
  assert.equal((await run("publish", staged.records)).published, 1);
  assert.equal((await run("verify")).verified, 1);
  assert.equal(
    (
      await m.query("SELECT 1 FROM demoOwnedRoutes WHERE kind='domain' AND churchId=? AND routeKey=? AND entityId<>?", [
        id,
        host.toLowerCase(),
        padded,
      ])
    )[0].length,
    1
  );
  assert.equal((await m.query("SELECT id FROM people WHERE churchId=?", [neighbor]))[0].length, 1);
  assert.equal(
    (await m.query("SELECT churchId FROM demoPublicOwners WHERE churchId=? AND kind='planType'", [id]))[0].length,
    1
  );
  // Recent access and archived status must survive a storage-only move.
  const full = (step, items = [{ id: neighbor }]) => run(step, items, cohorts.all.cutoff);
  const archived = process.argv[3] === "numeric";
  await m.query("UPDATE churches SET registrationDate=NOW(), archivedDate=IF(?,NOW(),NULL) WHERE id=?", [
    archived,
    neighbor,
  ]);
  const [before] = await m.query("SELECT * FROM churches WHERE id=?", [neighbor]);
  const sharedRows = async () =>
    Promise.all(
      ["userChurches", "accessLogs"].map(
        async (table) => (await m.query("SELECT * FROM " + table + " WHERE churchId=? ORDER BY id", [neighbor]))[0]
      )
    );
  const accessBefore = await sharedRows();
  assert.deepEqual(
    accessBefore.map((rows) => rows.length),
    [1, 2]
  );
  const remaining = await candidates(m, cohorts.all.cutoff);
  assert(!remaining.includes(id) && remaining.includes(neighbor));
  await assert.rejects(run("pause", [{ id: neighbor }]), /church changed/);
  const rehearsal = await full("rehearse");
  assert(rehearsal.records[0].rows >= 4 && !files.has(neighbor));
  const initial = await full("stage");
  await assert.rejects(full("restage"), { code: "ERR_ASSERTION" });
  await full("pause");
  await m.query("UPDATE people SET displayName='Concurrent write' WHERE churchId=?", [neighbor]);
  assert.deepEqual(await full("publish", initial.records), { published: 0, changed: [neighbor] });
  const current = await full("restage");
  assert.notEqual(current.records[0].fingerprint, initial.records[0].fingerprint);
  assert.equal((await full("publish", current.records)).published, 1);
  assert.equal((await full("verify")).verified, 1);
  assert.deepEqual((await m.query("SELECT * FROM churches WHERE id=?", [neighbor]))[0], before);
  assert.deepEqual(await sharedRows(), accessBefore);
  assert(!(await candidates(m, cohorts.all.cutoff)).includes(neighbor));
  console.log(
    "Verified all-church rehearsal, concurrent write protection, shared login records and directory preservation"
  );
  console.log(
    "Verified snapshot, changed-source and login guards, cancellation, publication, routing and neighbor isolation"
  );
} finally {
  for (const db of Object.values(dbs)) db.destroy();
}
