// Executed next to a private staging copy of the candidate service, never installed.
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { serialize } = require("node:v8");

function digest(db, layout, version, life) {
  const hash = createHash("sha256");
  for (const { module, name } of layout) {
    const table = life.physical(module, name, version);
    hash.update(serialize([module, name]));
    const query = db.prepare("SELECT * FROM " + life.quote(table) + " ORDER BY rowid");
    query.setReadBigInts(true);
    for (const row of query.iterate()) hash.update(serialize(Object.entries(row)));
  }
  return hash.digest("hex");
}

async function upgrade(life, file, church, layout, backups, prefix) {
  const inspect = () => {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const meta = life.verify(db, church);
      assert(!meta.legacy && !life.planUpgrade(church, meta.layout, layout));
      return meta.version;
    } finally {
      db.close();
    }
  };
  const before = inspect();
  assert(before === 3 || before === (church === "2ZSd14aDYE4" ? 1 : 2));
  if (before === 3) return false;
  const steps = life.schemaMigrations.slice();
  assert(steps.length === 3);
  if (before === 1) {
    assert(prefix?.version === 2 && prefix.name === steps[1].name && typeof prefix.up === "function");
    steps[1] = prefix;
  }
  for (let i = before; i < steps.length; i++) {
    const step = steps[i];
    steps[i] = {
      ...step,
      up(ctx) {
        const original = digest(ctx.db, ctx.layout, i, life);
        const result = step.up(ctx);
        assert(digest(ctx.db, ctx.layout, i + 1, life) === original, "Unexpected row changes");
        return result;
      },
    };
  }
  // The wrapped migration always creates and confirms a pre-upgrade backup on
  // S3 before the first DDL statement in live mode. Both steps commit together.
  assert(await life.migrate(file, church, layout, backups, steps));
  assert(inspect() === 3);
  return true;
}

async function exercise(life, execute, church, layout) {
  for (const { module, name } of layout) {
    const sql = "SELECT count(*) AS n FROM " + life.quote(name) + " WHERE churchId=?";
    const result = await execute({ op: "query", church, module, sql, args: [church] });
    assert(result.ok && Number.isSafeInteger(result.rows[0].n));
  }
}

async function main() {
  const life = require("./lifecycle.cjs");
  const [mode, church, source] = process.argv.slice(2);
  const root = process.env.STORE_DIR;
  const layout = life.configuredLayout(process.env.STORE_LAYOUT);
  const file = path.join(root, church + ".sqlite"),
    backups = path.join(root, "backups");
  assert(layout.length === 134 && ["Hchi650pfrH", "2ZSd14aDYE4"].includes(church));
  assert(process.env.STORE_INDEX_PHASE === "all" && process.env.STORE_BACKUP_STAGE === "production");
  const prefix = church === "2ZSd14aDYE4" ? require("./historical.cjs").schemaMigrations[1] : null;
  if (mode === "rehearse") {
    assert(!process.env.STORE_S3_BUCKET && !process.env.STORE_SINGLE_PILOT && !fs.existsSync(file));
    assert(source === "/var/lib/church-store/" + church + ".sqlite");
    fs.renameSync(await life.snapshot(source, church, backups, "rehearsal"), file);
  } else {
    assert(mode === "apply" && root === "/var/lib/church-store" && !source);
    assert(process.env.STORE_S3_BUCKET && process.env.STORE_SINGLE_PILOT === church);
    if (church === "Hchi650pfrH") require("./ironwood.cjs").create(root, backups, layout).assertAvailable();
  }
  const lock = life.lockStore(root);
  try {
    await upgrade(life, file, church, layout, backups, prefix);
    if (mode === "rehearse") {
      await exercise(life, require("./store.cjs").execute, church, layout);
    }
    if (mode === "apply" && church === "Hchi650pfrH")
      require("./ironwood.cjs").create(root, backups, layout).assertAvailable();
    console.log("Verified", mode, "schema v3, migration history, row equality and all 134 tables");
  } finally {
    lock.close();
  }
}
if (require.main === module)
  main().catch((err) => {
    console.error(
      "Dedicated migration stopped",
      err.code || "CHECK_FAILED",
      err.stack?.split("\n").find((line) => line.includes("dedicated.cjs:")),
    );
    process.exitCode = 1;
  });
module.exports = { upgrade, exercise };
