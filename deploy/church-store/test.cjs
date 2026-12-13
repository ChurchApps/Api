const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
process.env.STORE_DIR = fs.mkdtempSync("/tmp/demo-church-store-");
const { execute } = require("./store.cjs");
const layout = ["membership", "attendance"].map((module) => ({
  module,
  name: "campuses",
  columns: [
    { name: "id", kind: "varchar", pk: true },
    { name: "churchId", kind: "varchar" },
    { name: "removed", kind: "bit", def: "b'0'" },
  ],
  indexes: [],
}));
const a = "LAB00000001",
  b = "LAB00000002";
test("one durable file per church, table collisions, no fallback or statement escape", (t) => {
  t.after(() => fs.rmSync(process.env.STORE_DIR, { recursive: true, force: true }));
  const open = (church) => execute({ church, op: "create", layout });
  const run = (sql, args = [], church = a, module = "attendance") => execute({ church, op: "query", module, sql, args });
  const read = "select * from `campuses` where removed=0";
  assert.throws(() => run(read));
  assert.throws(() => open("../bad/path"));
  open(a);
  open(b);
  assert.throws(() => open(a));
  const add = "insert into `campuses` (`id`,`churchId`) values (?,?)";
  assert.equal(run(add, ["first", a]).changes, 1);
  assert.throws(() => run(add, ["second", b]));
  assert.throws(() => run("attach database ':memory:' as db"));
  assert.throws(() => run("drop table campuses"));
  assert.throws(() => run("select * from manifest"));
  assert.equal(run(read, [], b).rows.length, 0);
  assert.equal(run(read, [], a, "membership").rows.length, 0);
  assert.equal(run(read).rows[0].id, "first");
  assert.equal(run(read).types.removed, "bit");
  for (const op of ["rollback", "commit"]) {
    const tx = execute({ op: "begin", church: a }).id;
    execute({ church: a, op: "query", module: "attendance", sql: add, args: ["next", a], tx });
    assert.equal(run(read).rows.length, 1);
    assert.throws(() => execute({ church: b, op, tx }));
    execute({ church: a, op, tx });
    assert.throws(() => execute({ church: a, op, tx }));
    assert.equal(run(read).rows.length, op === "commit" ? 2 : 1);
  }
});

test("offline customization upgrade is additive, scoped and idempotent", (t) => {
  const { upgrade } = require("./upgrade.cjs");
  const { DatabaseSync } = require("node:sqlite");
  const { createTables } = require("./store.cjs");
  const dir = fs.mkdtempSync("/tmp/demo-additive-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = dir + "/" + a + ".sqlite";
  const db = new DatabaseSync(file);
  db.exec("create table manifest(church text,layout text)");
  const before = [...layout, ...["people", "questions"].map((name) => ({ ...layout[0], name }))];
  db.prepare("insert into manifest values (?,?)").run(a, JSON.stringify(before));
  createTables(db, a, before);
  db.prepare("insert into attendance_campuses(id,churchId) values(?,?)").run("original", a);
  db.close();
  const additions = ["churchCustomizations", "customFieldValues", "customFields"].map((name) => ({
    ...layout[0],
    name,
  }));
  assert.throws(() =>
    upgrade(file, [...additions.slice(0, 2), { ...additions[2], indexes: [{ columns: ["bad column"] }] }]),
  );
  assert.equal(upgrade(file, additions), 5);
  assert.equal(upgrade(file, additions), 0);
  const check = new DatabaseSync(file);
  try {
    assert.equal(check.prepare("select id from attendance_campuses").get().id, "original");
    assert.equal(JSON.parse(check.prepare("select layout from manifest").get().layout).length, 7);
    check.prepare("select disablePrivateMessages,showIf from people,questions").all();
    assert.throws(() => check.prepare("insert into customFields(id,churchId) values(?,?)").run("wrong", b));
  } finally {
    check.close();
  }
});
