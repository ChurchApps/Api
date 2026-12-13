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
