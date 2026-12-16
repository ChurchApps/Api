// Read no user data. Build representative fixtures entirely from checked-in
// manifests. Run from the Api checkout with Node 24.
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import { mkdtempDisposableSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import lifecycle from "../../deploy/church-store/lifecycle.cjs";
import layout from "../shared-trial/tenants-v1.json" with { type: "json" };
import { upgrade } from "../shared-trial/schema.mjs";

const church = "IDX16400001";
const plan = (db, sql, args) =>
  db
    .prepare("EXPLAIN QUERY PLAN " + sql)
    .all(...args)
    .map((r) => r.detail)
    .join(", ");
const workloads = {
  people: [
    "SELECT * FROM membership_people WHERE churchId=? AND removed=0 ORDER BY lastName,firstName LIMIT 25",
    [church],
  ],
  timeline: [
    "SELECT * FROM messaging_messages WHERE churchId=? AND conversationId=? ORDER BY timeSent DESC LIMIT 25",
    [church, "channel1"],
  ],
  upcoming: [
    "SELECT * FROM doing_plans WHERE churchId=? AND planTypeId=? ORDER BY serviceDate DESC LIMIT 25",
    [church, "type1"],
  ],
  times: ["SELECT * FROM doing_times WHERE churchId=? AND planId=?", [church, "p1"]],
};
function populate(db, size) {
  const person = db.prepare("INSERT INTO membership_people(id,churchId,removed,lastName,firstName) VALUES(?,?,?,?,?)");
  const message = db.prepare("INSERT INTO messaging_messages(id,churchId,conversationId,timeSent) VALUES(?,?,?,?)");
  const schedule = db.prepare("INSERT INTO doing_plans(id,churchId,planTypeId,serviceDate) VALUES(?,?,?,?)");
  const time = db.prepare("INSERT INTO doing_times(id,churchId,planId,serviceTimeType) VALUES(?,?,?,?)");
  const start = performance.now();
  db.exec("BEGIN");
  for (let i = 0; i < size; i++) {
    const stamp = new Date(1690000000000 + i * 60000).toISOString();
    person.run("p" + i, church, Number(i % 31 === 0), "García" + ((i * 29) % 299), "名" + i);
    message.run("m" + i, church, "channel" + (i % 7), stamp);
    schedule.run("p" + i, church, "type" + (i % 13), stamp);
    time.run("t" + i, church, "p" + Math.floor(i / 3), "service");
  }
  db.exec("COMMIT");
  return Math.round(performance.now() - start);
}

function bench(file, size, version) {
  const db = new DatabaseSync(file);
  try {
    lifecycle.beginNewChurch(db);
    db.exec("CREATE TABLE manifest(church TEXT PRIMARY KEY,layout TEXT NOT NULL)");
    db.prepare("INSERT INTO manifest VALUES(?,?)").run(church, JSON.stringify(layout));
    lifecycle.createTables(db, church, layout, version);
    lifecycle.initializeSchema(db, lifecycle.schemaMigrations.slice(0, version));
    db.exec("COMMIT");
    const insertMs = populate(db, size);
    lifecycle.verify(db, church);
    const bytes = db.prepare("PRAGMA page_size").get().page_size * db.prepare("PRAGMA page_count").get().page_count;
    const indexes = db
      .prepare("SELECT count(*) AS n FROM sqlite_schema WHERE type='index' AND sql IS NOT NULL")
      .get().n;
    const result = {};
    console.log({ version, rowsPerTable: size, indexes, bytes, insertMs });
    for (const [k, [sql, args]] of Object.entries(workloads)) {
      const statement = db.prepare(sql);
      const rows = statement.all(...args);
      const delays = [];
      for (let n = 0; n < 50; n++) {
        const then = performance.now();
        statement.all(...args);
        delays.push(Math.round((performance.now() - then) * 1000));
      }
      delays.sort((a, b) => a - b);
      const detail = plan(db, sql, args);
      if (version === 3 && size >= 1000) {
        assert.match(detail, /SEARCH .*_v3_/);
        assert.doesNotMatch(detail, /TEMP B-TREE/);
      }
      console.log(k, "median us", delays[24], "p95 us", delays[47], detail);
      result[k] = createHash("sha256").update(JSON.stringify(rows)).digest("hex");
    }
    return result;
  } finally {
    db.close();
  }
}
const root = mkdtempDisposableSync(join(tmpdir(), "index-audit-"));
try {
  for (const size of [0, 25, 1000, 10000]) {
    const run = (version) => bench(join(root.path, size + "-" + version + ".sqlite"), size, version);
    const before = run(2);
    assert.deepEqual(before, run(3));
    const file = join(root.path, size + "-2.sqlite");
    const start = performance.now();
    assert(await lifecycle.migrate(file, church, layout, join(root.path, "backups"), lifecycle.schemaMigrations));
    console.log("Local v2 upgrade with verified snapshot ms", Math.round(performance.now() - start));
    const migrated = new DatabaseSync(file, { readOnly: true });
    try {
      for (const [k, [sql, args]] of Object.entries(workloads)) {
        assert.equal(
          createHash("sha256")
            .update(JSON.stringify(migrated.prepare(sql).all(...args)))
            .digest("hex"),
          before[k],
        );
      }
      console.log("Reclaimable pages in upgraded file", migrated.prepare("PRAGMA freelist_count").get().freelist_count);
    } finally {
      migrated.close();
    }
  }
} finally {
  root.remove();
}

const db = new DatabaseSync(":memory:");
try {
  upgrade(db);
  for (const sql of [
    "SELECT id FROM users WHERE shared_email_lookup_key(email)=?",
    "SELECT id FROM churches WHERE archivedDate IS NULL AND shared_domain_key(subDomain)=?",
    "SELECT churchId FROM userChurches WHERE userId=?",
    "SELECT churchId FROM demoOwnedRoutes WHERE kind='roleUser' AND entityId=?",
    "SELECT churchId FROM demoOwnedRoutes WHERE kind='site' AND shared_domain_key(routeKey)=?",
    "SELECT engine FROM demoChurchStorage WHERE churchId COLLATE NOCASE=?",
  ]) {
    const detail = plan(db, sql, ["fixture"]);
    console.log(detail);
    assert.match(detail, /SEARCH /);
  }
} finally {
  db.close();
}
