// Disposable local rehearsal, run from the private installer scratch directory.
// Never inherit the deployed storage path, service credentials or S3 settings.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { setTimeout: delay } = require("node:timers/promises");

process.umask(0o077);
for (const key of Object.keys(process.env)) if (/^(STORE_|AWS_)/.test(key)) delete process.env[key];
const root = fs.mkdtempSync(path.join(__dirname, ".rehearsal-"));
Object.assign(process.env, {
  STORE_DIR: root, STORE_LAYOUT: path.join(__dirname, "layout.json"),
  STORE_UPGRADE_START_MS: "5000", STORE_UPGRADE_INTERVAL_MS: "250", STORE_UPGRADE_IDLE_MS: "50",
});
const life = require("./lifecycle.cjs");
const { execute, restoreChurch, startMaintenance } = require("./store.cjs");
const layout = JSON.parse(fs.readFileSync(process.env.STORE_LAYOUT, "utf8"));
const id = "AUTO0000001", control = "AUTO0000002";
const target = path.join(root, id + ".sqlite");
let last = {};
const health = async () => {
  last = (await execute({ op: "health" })).schemaMaintenance;
  return last;
};
function failure(error) {
  const line = Number(/rehearsal\.cjs:(\d+):/.exec(String(error?.stack))?.[1]) || 0;
  console.error("Automatic schema rehearsal failed", phase);
  console.error("Rehearsal counters", line, last.checked || 0, last.deferred || 0,
    last.upgraded || 0, last.failed || 0, last.retries || 0, last.passes || 0);
}
const read = async (church, interactive = true) => (await execute({
  op: "query", church, interactive, module: "membership", sql: "SELECT id FROM people WHERE churchId=?", args: [church],
})).rows.map(row => row.id).sort();
const write = (key, tx) => execute({
  op: "query", church: id, module: "membership", sql: "INSERT INTO people(id,churchId) VALUES(?,?)", args: [key, id], tx,
});
const timeout = setTimeout(() => {
  failure();
  process.exit(1);
}, 85000);
let phase = "fixture";
async function waitFor(condition) {
  while (!condition(await health())) await delay(5);
}
function version(file) {
  const db = new DatabaseSync(file);
  try { return life.verify(db, id).version; } finally { db.close(); }
}

async function main() {
  const db = new DatabaseSync(target);
  try {
    life.beginNewChurch(db);
    db.exec("CREATE TABLE manifest(church TEXT PRIMARY KEY,layout TEXT NOT NULL)");
    db.prepare("INSERT INTO manifest VALUES(?,?)").run(id, JSON.stringify(layout));
    life.createTables(db, id, layout, 2);
    life.initializeSchema(db, life.schemaMigrations.slice(0, 2));
    db.prepare(`WITH RECURSIVE gen(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM gen WHERE i<80000)
      INSERT INTO messaging_messages(id,churchId,conversationId,timeSent)
      SELECT printf('MSG%08d',i),?,printf('GRP%08d',i%501),datetime(1700000000+i,'unixepoch') FROM gen`).run(id);
    db.exec("COMMIT; PRAGMA journal_mode=WAL");
  } finally { db.close(); }
  assert(fs.statSync(target).size >= 10 * 1024 ** 2);
  await execute({ op: "create", church: control, layout });
  await write("before");
  const backup = await life.snapshot(target, id, path.join(root, "source"), "periodic");
  assert.equal(version(backup), 2);
  phase = "concurrent-write";
  startMaintenance();
  assert.deepEqual(await read(id, false), ["before"]);
  assert.equal((await health()).remaining, 0);
  assert.deepEqual(await read(id), ["before"]);
  assert.equal((await health()).remaining, 1);
  await waitFor(state => state.active && !state.checked);
  const tx = (await execute({ op: "begin", church: id })).id;
  await write("during", tx);
  assert.deepEqual(await read(id), ["before"]);
  assert.deepEqual(await read(control), []);
  await execute({ op: "commit", church: id, tx });
  assert.deepEqual(await read(id), ["before", "during"]);
  phase = "idle-upgrade";
  let requests = 0;
  let gap = 0;
  while (!(await health()).upgraded) {
    assert.equal(last.failed, 0);
    const start = performance.now();
    assert.deepEqual(await read(control), []);
    requests++;
    await delay(10);
    gap = Math.max(gap, performance.now() - start);
  }
  assert.equal((await health()).failed, 0);
  assert(requests && gap < 2000);
  assert.equal(version(target), life.schemaMigrations.length);
  assert.deepEqual(await read(id), ["before", "during"]);
  phase = "restore";
  await restoreChurch(id, backup);
  assert.equal(version(target), life.targetSteps(2).length);
  assert.deepEqual(await read(id), ["before"]);
  assert.deepEqual(await read(control), []);
  console.log("Automatic schema rehearsal passed", { requests, maxGapMs: Math.ceil(gap) });
}

main().catch(error => {
  failure(error);
  process.exitCode = 1;
}).finally(() => {
  clearTimeout(timeout);
  fs.rmSync(root, { recursive: true, force: true });
});
