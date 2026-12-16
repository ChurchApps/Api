const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { join } = require("node:path");
const { tmpdir } = require("node:os");
const { DatabaseSync } = require("node:sqlite");
const { spawnSync } = require("node:child_process");
const life = require("./lifecycle.cjs");
const manifest = require.resolve("../../tools/shared-trial/tenants-v1.json");
const layout = require(manifest);
const one = "TEST0001";
const two = "TEST0002";
const three = "TEST0003";

function fixture(t) {
  const dir = fs.mkdtempDisposableSync(join(tmpdir(), "sqlite-index-maintenance-"));
  t.after(() => dir.remove());
  const root = dir.path;
  function create(church, version = 2) {
    const db = new DatabaseSync(join(root, church + ".sqlite"));
    try {
      db.exec("PRAGMA journal_mode=WAL");
      life.beginNewChurch(db);
      db.exec("CREATE TABLE manifest (church TEXT PRIMARY KEY, layout TEXT NOT NULL)");
      db.prepare("INSERT INTO manifest VALUES (?,?)").run(church, JSON.stringify(layout));
      life.createTables(db, church, layout, version);
      life.initializeSchema(db, life.schemaMigrations.slice(0, version));
      db.prepare("INSERT INTO membership_people(id,churchId,lastName) VALUES('one',?,?)").run(church, "山田");
      db.exec("COMMIT");
    } finally {
      db.close();
    }
  }
  function version(church, file = join(root, church + ".sqlite")) {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      assert.equal(db.prepare("SELECT lastName FROM membership_people").get().lastName, "山田");
      return life.verify(db, church).version;
    } finally {
      db.close();
    }
  }
  function run(args, { env = {}, failed = false, preload = [] } = {}) {
    const result = spawnSync(process.execPath, [...preload, join(__dirname, "index-maintenance.cjs"), ...args], {
      env: { STORE_DIR: root, STORE_LAYOUT: manifest, ...env },
      encoding: "utf8",
    });
    assert.equal(result.status, failed ? 1 : 0, result.stderr);
    assert.doesNotMatch(result.stderr + result.stdout, /TEST000|山田|\.sqlite|sqlite-index-maintenance-/);
    return JSON.parse(failed ? result.stderr : result.stdout);
  }
  return { root, create, version, run };
}

test("offline preflight and explicit batch upgrade preserve rows, keep a v2 snapshot and skip current files", (t) => {
  const { root, create, version, run } = fixture(t);
  create(one);
  create(two, 3);
  create(three);
  const args = ["--local-only", one, two, three];
  assert.deepEqual(run(["--check", ...args]), { phase: "checked", selected: 3, pending: 2, current: 1, upgraded: 0 });
  assert.equal(version(one), 2);
  assert.equal(fs.existsSync(join(root, "backups")), false);
  assert.deepEqual(run(["--apply", ...args]), { phase: "applied", selected: 3, pending: 0, current: 1, upgraded: 2 });
  assert.deepEqual(run(["--apply", ...args]), { phase: "applied", selected: 3, pending: 0, current: 3, upgraded: 0 });
  assert.equal(fs.existsSync(join(root, "backups", two)), false);
  for (const church of [one, three]) {
    assert.equal(version(church), 3);
    const dir = join(root, "backups", church);
    const snapshots = fs.readdirSync(dir);
    assert.equal(snapshots.length, 1);
    assert.match(snapshots[0], /-pre-upgrade-/);
    assert.equal(version(church, join(dir, snapshots[0])), 2);
  }
});

test("an active worker blocks maintenance, and a failed preflight leaves every church untouched", (t) => {
  const { root, create, version, run } = fixture(t);
  const args = ["--apply", "--local-only", one];
  create(one);
  const lock = life.lockStore(root);
  try {
    assert.equal(run(args, { failed: true }).phase, "store-lock");
  } finally {
    lock.close();
  }
  assert.equal(run([...args, two], { failed: true }).phase, "preflight");
  create(two);
  fs.writeFileSync(join(root, two + ".frozen"), "");
  assert.equal(run([...args, two], { failed: true }).phase, "preflight");
  fs.symlinkSync(join(root, one + ".sqlite"), join(root, three + ".sqlite"));
  assert.equal(run(["--apply", "--local-only", three], { failed: true }).phase, "preflight");
  assert.equal(version(one), 2);
  assert.equal(fs.existsSync(join(root, "backups")), false);
});

test("refuses unrelated schema upgrades", (t) => {
  const { root, create, version, run } = fixture(t);
  create(one);
  const file = join(root, "changed.json");
  const changed = structuredClone(layout);
  changed[0].columns.push({ ...changed[0].columns.at(-1), pk: false, def: null, required: false, name: "extra" });
  assert.ok(life.planUpgrade(one, layout, changed));
  fs.writeFileSync(file, JSON.stringify(changed));
  const result = run(["--apply", "--local-only", one], { failed: true, env: { STORE_LAYOUT: file } });
  assert.equal(result.phase, "preflight");
  assert.equal(version(one), 2);
});

test("rejects wildcard, ambiguous, large and dedicated batches and incomplete hosted backup settings", (t) => {
  const { run } = fixture(t);
  for (const ids of [[], ["*"], [one, one], ["Hchi650pfrH"], ["2ZSd14aDYE4"], Array.from({ length: 9 }, (_, i) => String(i + 1))]) {
    assert.equal(run(["--apply", "--local-only", ...ids], { failed: true }).phase, "configuration");
  }
  const env = { STORE_BACKUP_STAGE: "production", STORE_CANONICAL_CREATE: "true", STORE_ROLLING_BUCKET: "fixture" };
  for (const args of [["--apply", one], ["--apply", "--local-only", one]]) {
    assert.equal(run(args, { env, failed: true }).phase, "configuration");
  }
});

test("a failed off-host checksum stops the batch before changing that church", (t) => {
  const { root, create, version, run } = fixture(t);
  create(one);
  create(two);
  create(three);
  const mock = join(root, "mock.cjs");
  fs.writeFileSync(mock, `
    let calls = 0;
    require("node:child_process").execFile = (command, args, options, done) => {
      if (command !== "/usr/bin/aws" || args[args.indexOf("--bucket") + 1] !== "ops-test") throw Error();
      const key = args[args.indexOf("--key") + 1];
      if (!key.startsWith("production/churches/")) throw Error();
      const expected = args[args.indexOf("--checksum-sha256") + 1];
      done(null, JSON.stringify({ ChecksumSHA256: ++calls === 1 ? expected : "invalid" }));
    };
  `);
  const env = {
    STORE_BACKUP_STAGE: "production",
    STORE_CANONICAL_CREATE: "true",
    STORE_S3_BUCKET: "ops-test",
    STORE_ROLLING_BUCKET: "rolling-test",
  };
  const result = run(["--apply", one, two, three], { env, failed: true, preload: ["--require", mock] });
  assert.equal(result.phase, "backup-and-migrate");
  assert.equal(result.upgraded, 1);
  assert.equal(result.pending, 2);
  assert.equal(version(one), 3);
  assert.equal(version(two), 2);
  assert.equal(version(three), 2);
});
