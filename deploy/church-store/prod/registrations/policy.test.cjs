const assert = require("node:assert/strict");
const { test } = require("node:test");
const { handler, runPolicy } = require("./policy.cjs");

const registry = {
  demoChurchStorage: "churchId",
  demoOwnedRoutes: "kind,routeKey",
  demoPublicOwners: "kind,resourceId",
  demoStorageSettings: "id",
};
const sampleChurch = "Smoke000001";
const assigned = { churchId: "Existing001", engine: "sqlite2", assignedAt: "2026-12-14 08:00:00" };

function fakeDatabase({ policy = null, tables = Object.keys(registry), assignments = [], changedAfterWrite, mysqlTable } = {}) {
  const existing = new Set(tables);
  const ddl = [];
  const writes = [];
  const events = [];
  let pending = policy;
  const read = (rows) => [rows];
  return {
    get policy() { return policy; },
    ddl,
    events,
    writes,
    async query(sql, params) {
      events.push(sql);
      if (sql.includes("information_schema.tables")) {
        assert.deepEqual(params, [Object.keys(registry)]);
        return read([...existing].map((name) => ({ name, engine: "InnoDB" })));
      }
      if (sql.startsWith("SHOW INDEX FROM ")) {
        const name = sql.split(" ")[3];
        return read(registry[name].split(",").map((Column_name, i) => ({ Column_name, Seq_in_index: i + 1 })));
      }
      if (sql.endsWith("LIMIT 0") || sql.startsWith("SET TRANSACTION ") || sql.startsWith("START TRANSACTION")) return read([]);
      if (sql.startsWith("CREATE TABLE IF NOT EXISTS ")) {
        const name = sql.split(" ")[5];
        assert(registry[name]);
        ddl.push(name);
        existing.add(name);
        return read([]);
      }
      if (sql.startsWith("SELECT newChurchEngine AS engine FROM demoStorageSettings WHERE id=1")) {
        return read(pending === null ? [] : [{ engine: pending }]);
      }
      if (sql.startsWith("SELECT churchId,engine,assignedAt FROM demoChurchStorage ORDER BY churchId")) {
        return read(writes.length && changedAfterWrite ? changedAfterWrite : assignments);
      }
      assert.fail("Unexpected query: " + sql);
    },
    async execute(sql, params) {
      events.push(sql);
      if (sql === "INSERT INTO demoStorageSettings (id,newChurchEngine) VALUES (1,'mysql')") {
        assert.equal(pending, null);
        writes.push("seed");
        pending = "mysql";
        return [{ affectedRows: 1 }];
      }
      if (sql === "UPDATE demoStorageSettings SET newChurchEngine=? WHERE id=1") {
        writes.push("update");
        [pending] = params;
        return [{ affectedRows: 1 }];
      }
      if (sql.includes("JOIN churches c ON")) {
        assert.deepEqual(params, [sampleChurch]);
        assert(sql.includes("s.engine='sqlite2'") && sql.includes("c.archivedDate IS NULL"));
        return read([{ 1: 1 }]);
      }
      const smoke = /^SELECT 1 FROM ([A-Za-z]+) WHERE churchId=\? LIMIT 1$/.exec(sql);
      assert(smoke, "Unexpected execute: " + sql);
      assert.deepEqual(params, [sampleChurch]);
      return read(smoke[1] === mysqlTable ? [{ 1: 1 }] : []);
    },
    async commit() {
      events.push("commit");
      policy = pending;
    },
    async rollback() {
      events.push("rollback");
      pending = policy;
    },
  };
}

test("an unprepared status is read only and exposes no assignment details", async () => {
  const db = fakeDatabase({ tables: [] });
  assert.deepEqual(await runPolicy(db, "status"), {
    ready: false, previousPolicy: null, policy: null, assignments: 0,
  });
  assert.deepEqual(db.ddl, []);
  assert.deepEqual(db.writes, []);
  assert(db.events.includes("START TRANSACTION READ ONLY"));
  assert.equal(db.events.at(-1), "rollback");
});

test("prepare creates only missing tables and seeds an absent policy with mysql", async () => {
  const db = fakeDatabase({ assignments: [assigned], tables: ["demoChurchStorage", "demoOwnedRoutes"] });
  assert.deepEqual(await runPolicy(db, "prepare"), {
    ready: true, previousPolicy: null, policy: "mysql", assignments: 1, assignmentsUnchanged: true,
  });
  assert.deepEqual(db.ddl, ["demoPublicOwners", "demoStorageSettings"]);
  assert.deepEqual(db.writes, ["seed"]);
  assert.equal(db.policy, "mysql");
  const existing = fakeDatabase({ policy: "sqlite2", assignments: [assigned] });
  assert.equal((await runPolicy(existing, "prepare")).policy, "sqlite2");
  assert.deepEqual(existing.ddl, []);
  assert.deepEqual(existing.writes, []);
});

test("enable and pause update only the policy and are safe to repeat", async () => {
  const db = fakeDatabase({ policy: "mysql", assignments: [assigned] });
  assert.equal((await runPolicy(db, "enable")).policy, "sqlite2");
  assert.equal((await runPolicy(db, "enable")).policy, "sqlite2");
  assert.equal((await runPolicy(db, "pause")).policy, "mysql");
  assert.deepEqual(db.writes, ["update", "update"]);
  assert.deepEqual(db.ddl, []);
});

test("an assignment change with the same count rolls back the policy update", async () => {
  const db = fakeDatabase({
    policy: "mysql",
    assignments: [assigned],
    changedAfterWrite: [{ ...assigned, engine: "paused" }],
  });
  await assert.rejects(runPolicy(db, "enable"), { code: "ERR_ASSERTION" });
  assert.equal(db.policy, "mysql");
  assert.equal(db.events.at(-1), "rollback");
});

test("smoke status verifies SQLite placement and catches any MySQL role rows", async () => {
  const db = fakeDatabase({ policy: "sqlite2", assignments: [assigned] });
  const report = await runPolicy(db, "status", sampleChurch);
  assert.deepEqual(report.smoke, { sqlite2: true, mysqlTenantTablesChecked: 7, mysqlTenantRows: 0 });
  assert(!JSON.stringify(report).includes(sampleChurch));
  assert(!JSON.stringify(report).includes(assigned.churchId));
  assert.deepEqual(db.writes, []);
  const polluted = fakeDatabase({ policy: "sqlite2", assignments: [assigned], mysqlTable: "rolePermissions" });
  await assert.rejects(runPolicy(polluted, "status", sampleChurch), { code: "ERR_ASSERTION" });
  assert.equal(polluted.events.at(-1), "rollback");
  await assert.rejects(runPolicy(db, "enable", sampleChurch), { code: "ERR_ASSERTION" });
  await assert.rejects(runPolicy(db, "status", "Hchi650pfrH"), { code: "ERR_ASSERTION" });
});

test("the Lambda rejects unbound payloads before it connects", async () => {
  assert.deepEqual(await handler('{"action":"enable"}'), { ok: false, phase: "challenge", code: "ERR_ASSERTION" });
});

test("activity uses only aggregate reads and rolls back even if the counts disagree", async () => {
  const calls = [];
  const counts = [{ churches: 3 }, { churches: 1 }];
  let total = 4;
  const db = {
    async query(sql) {
      calls.push(sql.trim().split(/\s+/)[0]);
      if (sql === "START TRANSACTION READ ONLY") return [];
      if (sql.startsWith("SELECT COUNT(*) AS total FROM churches")) return [[{ total }]];
      assert.match(sql, /SELECT NOW\(\).*INTERVAL 180 DAY/);
      return [counts];
    },
    async rollback() { calls.push("ROLLBACK"); },
  };
  assert.deepEqual(await runPolicy(db, "activity"), { total, counts });
  assert.deepEqual(calls, ["START", "SELECT", "SELECT", "ROLLBACK"]);
  total++;
  await assert.rejects(runPolicy(db, "activity"), { code: "ERR_ASSERTION" });
  assert.equal(calls.at(-1), "ROLLBACK");
  await assert.rejects(runPolicy(db, "activity", sampleChurch), { code: "ERR_ASSERTION" });
});
