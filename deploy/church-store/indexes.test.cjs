const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { join } = require("node:path");
const { tmpdir } = require("node:os");
const { DatabaseSync } = require("node:sqlite");
const child = require("node:child_process");
const layout = require("../../tools/shared-trial/tenants-v1.json");
const life = require("./lifecycle.cjs");
const { snapshotDigest } = require("./s3-backup.cjs");
const church = "ABC12012345";
const indexes = (db) =>
  db.prepare("SELECT name,sql FROM sqlite_schema WHERE type='index' AND sql IS NOT NULL ORDER BY name").all();
const unique = (db) => indexes(db).filter((i) => i.sql.includes("CREATE UNIQUE INDEX"));

function fixture(t, version = 2) {
  const dir = fs.mkdtempDisposableSync(join(tmpdir(), "sqlite-index-"));
  t.after(() => dir.remove());
  const root = dir.path;
  const file = join(root, church + ".sqlite");
  const backups = join(root, "backups");
  const open = (fn, path = file) => {
    const db = new DatabaseSync(path);
    try {
      return fn(db);
    } finally {
      db.close();
    }
  };
  open((db) => {
    life.beginNewChurch(db);
    db.exec("CREATE TABLE manifest (church TEXT PRIMARY KEY, layout TEXT NOT NULL)");
    db.prepare("INSERT INTO manifest VALUES (?,?)").run(church, JSON.stringify(layout));
    life.createTables(db, church, layout, version);
    life.initializeSchema(db, life.schemaMigrations.slice(0, version));
    db.prepare("INSERT INTO membership_people(id,churchId,lastName) VALUES('one',?,?)").run(church, "山田");
    db.exec("COMMIT");
    assert.equal(life.verify(db, church).version, version);
  });
  return { file, open, root, backups };
}

test("explicit upgrade matches fresh v3, restore preserves the snapshot index version", async (t) => {
  const { file, open, backups } = fixture(t);
  const fresh = fixture(t, 3);
  const keys = open(unique);
  const original = open(indexes);
  assert.equal(original.length, 233);
  assert.equal(await life.migrate(file, church, layout, backups), false);
  assert(await life.migrate(file, church, layout, backups, life.schemaMigrations));
  assert.equal(await life.migrate(file, church, layout, backups, life.schemaMigrations), false);
  const expected = fresh.open(indexes);
  assert.deepEqual(open(indexes), expected);
  assert.deepEqual(open(unique), keys);
  open((db) => {
    assert.equal(life.verify(db, church).version, 3);
    assert.equal(
      indexes(db).filter((i) => i.sql.endsWith('("churchId")') && !i.sql.startsWith("CREATE UNIQUE")).length,
      0,
    );
    assert.equal(db.prepare("SELECT lastName FROM membership_people").get().lastName, "山田");
    assert.throws(() => db.prepare("UPDATE membership_people SET churchId='another'").run(), /CHECK/);
    assert.throws(() => life.verify(db, church, life.schemaMigrations.slice(0, 2)), /newer/);
    db.exec("DROP INDEX membership_people_v3_directory");
    assert.throws(() => life.verify(db, church), /Unexpected database schema/);
  });
  const sources = fs.readdirSync(join(backups, church));
  assert.equal(sources.length, 1);
  const source = join(backups, church, sources[0]);
  assert.equal(
    open((db) => life.verify(db, church).version, source),
    2,
  );
  await life.restore(fresh.root, fresh.backups, layout, church, source);
  assert.deepEqual(fresh.open(indexes), original);
  assert.equal(
    fresh.open((db) => life.verify(db, church).version),
    2,
  );
});

test("v2 snapshots preserve indexes while required additive schema changes still run", async (t) => {
  const { file, open, backups } = fixture(t);
  const before = open(indexes);
  const saved = await life.snapshot(file, church, backups, "periodic");
  assert.equal(open(db => life.verify(db, church).version, saved), 2);
  assert.deepEqual(open(indexes, saved), before);
  const next = structuredClone(layout);
  next.find(t => t.module === "membership" && t.name === "people").columns.push({ name: "newField", kind: "char" });
  assert.equal(await life.migrate(file, church, next, backups), true);
  assert.equal(await life.migrate(file, church, next, backups), false);
  assert.equal(open(db => life.verify(db, church).version), 2);
  assert.deepEqual(open(indexes), before);
  assert.equal(open(db => db.prepare("SELECT newField FROM membership_people").get().newField), null);
});

test("failed index migration rolls back all index changes and the receipt", async (t) => {
  const { file, open, backups } = fixture(t);
  const before = open(indexes);
  const failed = [
    ...life.schemaMigrations,
    {
      version: 4,
      name: "forced_failure",
      up() {
        throw Error("forced");
      },
    },
  ];
  await assert.rejects(life.migrate(file, church, layout, backups, failed), /forced/);
  assert.deepEqual(open(indexes), before);
  assert.equal(
    open((db) => life.verify(db, church).version),
    2,
  );
});

test("v3 skips duplicate off-host upload only when the pre-upgrade snapshot matches the rolling checksum", async (t) => {
  const env = { STORE_S3_BUCKET: "test-operations", STORE_ROLLING_BUCKET: "test-rolling", STORE_BACKUP_STAGE: "demo" };
  const old = { ...process.env };
  Object.assign(process.env, env);
  t.after(() => {
    for (const key of Object.keys(env))
      if (old[key] === undefined) delete process.env[key];
      else process.env[key] = old[key];
  });
  let puts = 0;
  t.mock.method(child, "execFile", (command, args, options, done) => {
    assert.equal(command, "/usr/bin/aws");
    assert.equal(args[args.indexOf("--bucket") + 1], "test-operations");
    puts++;
    done(null, JSON.stringify({ ChecksumSHA256: args[args.indexOf("--checksum-sha256") + 1] }));
  });
  for (const stale of [false, true]) {
    const { file, open, backups } = fixture(t);
    const copy = await life.snapshot(file, church, backups, "periodic");
    const current = { sha256: await snapshotDigest(copy), uploadedAt: new Date().toISOString() };
    fs.writeFileSync(
      join(backups, church, ".rolling.json"),
      JSON.stringify({ stage: "demo", bucket: "test-rolling", current }),
    );
    if (stale) open((db) => db.exec("UPDATE membership_people SET lastName='new'"));
    await life.migrate(file, church, layout, backups, life.schemaMigrations);
    assert.equal(puts, Number(stale));
  }
});

test("production phases select new files only, including first access, transactions and writes on existing v2", (t) => {
  const { root, file, open } = fixture(t);
  const run = (phase, code) => {
    const result = child.spawnSync(
      process.execPath,
      [
        "-e",
        `
      const assert=require("node:assert/strict");
      const {execute}=require("./store.cjs");
      const read=async church=>(await execute({church,op:"query",module:"membership",sql:"SELECT lastName FROM people",args:[]},true)).rows;
      const create=async church=>(await execute({church,op:"create"},true)).schemaVersion;
      (async()=>{${code}})().catch(e=>{console.error(e);process.exitCode=1});
    `,
      ],
      {
        cwd: __dirname,
        encoding: "utf8",
        env: {
          STORE_DIR: root,
          STORE_BACKUP_STAGE: "production",
          STORE_INDEX_PHASE: phase,
          STORE_CANONICAL_CREATE: "true",
          STORE_LAYOUT: require.resolve("../../tools/shared-trial/tenants-v1.json"),
        },
      },
    );
    assert.equal(result.status, 0, result.stderr);
  };
  run(
    "canary",
    `
    assert.equal(await create("IDX16000001"),3);
    assert.equal(await create("ABC00000001"),2);
    assert.equal((await read("${church}"))[0].lastName,"山田");`,
  );
  run(
    "pause",
    `
    assert.equal((await read("IDX16000001")).length,0);
    assert.equal(await create("IDX16000002"),2);`,
  );
  assert.equal(
    open((db) => life.verify(db, church).version, file),
    2,
  );
  run(
    "all",
    `
    assert.equal((await read("${church}"))[0].lastName,"山田");
    const active="${church}";
    const {id:tx}=await execute({church:active,op:"begin"},true);
    await execute({church:active,op:"query",module:"membership",tx,sql:"UPDATE people SET lastName=? WHERE churchId=?",args:["changed",active]},true);
    await execute({church:active,op:"commit",tx},true);
    assert.equal((await read(active))[0].lastName,"changed");
    assert.equal(await create("ABC00000002"),3);`,
  );
  assert.equal(open((db) => life.verify(db, church).version), 2);
  assert.equal(fs.existsSync(join(root, "backups", church)), false);
});

test("future optional releases wait for access even across required changes, with no replay", async t => {
  const { file, root, backups, open } = fixture(t);
  // Load a real future worker without changing the production release or files.
  const code = fs.readFileSync(join(__dirname, "lifecycle.cjs"), "utf8")
    .replace("const indexPhase =", `schemaMigrations.push(
      { version: 4, name: "people_lookup", indexes: true, up: upgradeIndexes }
    );
    const indexPhase =`)
    .replace("return result;\n}\n\nfunction upgradeIndexes", `
      if (version >= 4 && name === "membership_people") add(name + "_v4", { columns: ["lastName"] });
      return result;
    }

    function upgradeIndexes`);
  fs.writeFileSync(join(root, "future.cjs"), code);
  fs.copyFileSync(join(__dirname, "s3-backup.cjs"), join(root, "s3-backup.cjs"));
  const release = require(join(root, "future.cjs"));
  const pending = () => open(db => release.pendingUpgrade(db, church, layout, { indexes: true }));
  const apply = (indexes = false) => release.migrate(file, church, layout, backups, undefined, { indexes });
  assert.equal(await apply(), false);
  assert.equal(pending(), true);
  assert.equal(open(db => release.currentManifest(db, church, layout, JSON.stringify(layout))).version, 2);
  release.schemaMigrations.push({ version: 5, name: "required", up({ db }) {
    db.exec("UPDATE membership_people SET lastName=lastName||'!'");
  } });
  assert.equal(await apply(), true);
  assert.equal(await apply(), false);
  assert.equal(open(db => release.verify(db, church)).physicalVersion, 2);
  assert.equal(open(indexes).some(i => i.name === "membership_people_v4"), false);
  assert.equal(pending(), true);
  assert.equal(await apply(true), true);
  assert.equal(pending(), false);
  assert.equal(await apply(true), false);
  assert.equal(open(db => release.verify(db, church)).physicalVersion, 4);
  assert.equal(open(indexes).some(i => i.name === "membership_people_v4"), true);
  assert.equal(open(db => db.prepare("SELECT lastName FROM membership_people").get().lastName), "山田!");
});
