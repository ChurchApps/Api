// Runs on Ironwood's private worker. No data or row digests leave the machine.
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { existsSync, renameSync, lstatSync } = require("node:fs");
const { join } = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { serialize } = require("node:v8");
const {
  configuredLayout,
  migrate,
  physical,
  planUpgrade,
  quote,
  schemaMigrations,
  snapshot,
  verify,
} = require("./lifecycle.cjs");

const church = "Hchi650pfrH";
const [mode, source] = process.argv.slice(2);
const root = process.env.STORE_DIR;
const layout = configuredLayout(process.env.STORE_LAYOUT);
const file = join(root, church + ".sqlite");
const backups = join(root, "backups");

function digest(db, tables, version) {
  const hash = createHash("sha256");
  let rows = 0;
  for (const { module, name } of tables) {
    const table = physical(module, name, version);
    if (version === 2) assert.equal(table, module + "_" + name);
    hash.update(serialize([module, name]));
    const query = db.prepare("SELECT * FROM " + quote(table) + " ORDER BY rowid");
    query.setReadBigInts(true);
    for (const row of query.iterate()) {
      hash.update(serialize(Object.entries(row)));
      rows++;
    }
  }
  return { rows, checksum: hash.digest("hex") };
}

function check(version) {
  assert(lstatSync(file).isFile());
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const meta = verify(db, church);
    assert(!meta.legacy && meta.version === version && meta.physicalVersion === version);
    assert(meta.layout.length === 134 && !planUpgrade(church, meta.layout, layout));
  } finally {
    db.close();
  }
}

async function run() {
  assert(schemaMigrations.length === 2 && layout.length === 134);
  if (mode === "rehearse") {
    assert(!process.env.STORE_SINGLE_PILOT && !process.env.STORE_S3_BUCKET);
    assert(source.endsWith("/" + church + ".sqlite") && !existsSync(file));
    renameSync(await snapshot(source, church, backups, "rehearsal"), file);
  } else {
    assert(mode === "live" && root === "/var/lib/church-store");
    assert(process.env.STORE_SINGLE_PILOT === church && process.env.STORE_S3_BUCKET);
    require("./ironwood.cjs").create(root, backups, layout).assertAvailable();
  }
  check(1);
  let count;
  const [baseline, rename] = schemaMigrations;
  const checked = {
    ...rename,
    up(ctx) {
      const before = digest(ctx.db, ctx.layout, 1);
      const result = rename.up(ctx);
      const after = digest(ctx.db, ctx.layout, 2);
      assert(before.rows === after.rows && before.checksum === after.checksum, "Row verification failed");
      count = after.rows;
      return result;
    },
  };
  assert(await migrate(file, church, layout, backups, [baseline, checked]));
  check(2);
  console.log("Verified", mode, "schema v2 with all 134 tables and", count, "rows unchanged");
  if (mode === "rehearse") {
    const { execute } = require("./store.cjs");
    for (const { module, name } of layout) {
      const sql = "SELECT COUNT(*) n FROM " + quote(name) + " WHERE churchId=?";
      const { rows } = await execute({ op: "query", church, module, sql, args: [church] });
      assert(Number.isSafeInteger(rows[0].n));
    }
    console.log("Verified all 134 logical table reads on the migrated copy");
  }
}
run().catch((error) => {
  console.error(
    "Schema check failed",
    mode,
    error.code,
    error.stack?.split("\n").find((line) => line.startsWith("    at ")),
  );
  process.exitCode = 1;
});
