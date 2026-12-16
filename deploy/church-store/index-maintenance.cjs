// Offline only. No worker route, directory scan, scheduler or implicit targets.
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const status = { phase: "configuration", selected: 0, current: 0, pending: 0, upgraded: 0 };
function requireSafe(condition) {
  if (!condition) throw Error("Index maintenance refused");
}

function stat(file) {
  return fs.lstatSync(file, { throwIfNoEntry: false });
}

function inspect(life, target, church, layout) {
  const db = new DatabaseSync(target, { readOnly: true });
  try {
    const meta = life.verify(db, church);
    requireSafe(!meta.legacy && [2, 3].includes(meta.version) && !life.planUpgrade(church, meta.layout, layout));
    return meta.version;
  } finally {
    db.close();
  }
}

async function main([mode, ...ids]) {
  process.umask(0o077);
  const life = require("./lifecycle.cjs");
  const env = process.env;
  const root = env.STORE_DIR;
  requireSafe(["--check", "--apply"].includes(mode) && !env.STORE_SINGLE_PILOT);
  const local = ids[0] === "--local-only";
  if (local) ids.shift();
  requireSafe(ids.length >= 1 && ids.length <= 8 && new Set(ids).size === ids.length);
  for (const id of ids) requireSafe(life.idPattern.test(id) && !["2ZSd14aDYE4", "Hchi650pfrH"].includes(id));
  status.selected = ids.length;
  requireSafe(life.schemaMigrations.length === 3 && life.schemaMigrations[2].name === "2026-12-16_single_church_indexes");
  const layout = life.configuredLayout(env.STORE_LAYOUT);
  requireSafe(layout && path.isAbsolute(root) && fs.realpathSync(root) === root && stat(root).isDirectory());
  const backups = env.STORE_BACKUPS || path.join(root, "backups");
  requireSafe(path.isAbsolute(backups) && backups !== root);
  if (local) {
    requireSafe(root !== "/var/lib/church-store" && !env.STORE_BACKUP_STAGE && !env.STORE_TLS_DIR);
    requireSafe(!env.STORE_S3_BUCKET && !env.STORE_ROLLING_BUCKET && !env.STORE_CANONICAL_CREATE);
  } else {
    const stage = env.STORE_BACKUP_STAGE;
    requireSafe(["production", "demo"].includes(stage));
    requireSafe((stage === "production") === (env.STORE_CANONICAL_CREATE === "true"));
    requireSafe(env.STORE_S3_BUCKET && env.STORE_ROLLING_BUCKET && env.STORE_S3_BUCKET !== env.STORE_ROLLING_BUCKET);
  }

  status.phase = "store-lock";
  const lock = life.lockStore(root);
  try {
    status.phase = "preflight";
    const planned = [];
    const storage = stat(backups) ? backups : path.dirname(backups);
    requireSafe(fs.realpathSync(storage) === storage && stat(storage).isDirectory());
    for (const church of ids) {
      const target = path.join(root, church + ".sqlite");
      const dir = path.join(backups, church);
      requireSafe(!stat(dir) || stat(dir).isDirectory());
      requireSafe(!stat(path.join(root, church + ".frozen")));
      // A reactivated live file can have an active archive receipt. Never open a cold copy.
      const marker = path.join(root, church + ".cold");
      if (stat(marker)) {
        requireSafe(stat(marker).isFile());
        const record = JSON.parse(fs.readFileSync(marker, "utf8"));
        requireSafe(record.church === church && record.active === true);
      }
      const file = stat(target);
      requireSafe(file?.isFile() && file.nlink === 1);
      // A read-only WAL connection can create -wal and -shm even after a clean shutdown.
      let size = file.size;
      for (const suffix of ["-wal", "-shm", "-journal"]) {
        const sidecar = stat(target + suffix);
        if (!sidecar) continue;
        requireSafe(sidecar.isFile() && sidecar.nlink === 1);
        size += sidecar.size;
      }
      if (inspect(life, target, church, layout) === 3) status.current++;
      else planned.push({ church, target, size });
    }
    status.pending = planned.length;
    if (planned.length) {
      status.phase = "capacity";
      // Allow for v2 snapshots, growth, journal and temporary index pages.
      const bytes = planned.reduce((total, item) => total + item.size, 0);
      for (const dir of new Set([root, storage])) {
        const { bavail, bsize } = fs.statfsSync(dir);
        requireSafe(bavail * bsize >= 4 * bytes + 64 * 1024 * 1024);
      }
    }
    if (mode === "--apply") {
      for (const { church, target } of planned) {
        status.phase = "backup-and-migrate";
        requireSafe(await life.migrate(target, church, layout, backups, life.schemaMigrations));
        status.upgraded++;
        status.pending--;
        status.phase = "verify";
        requireSafe(inspect(life, target, church, layout) === 3);
      }
    }
    status.phase = mode === "--apply" ? "applied" : "checked";
    console.log(JSON.stringify(status));
  } finally {
    lock.close();
  }
}

main(process.argv.slice(2)).catch(() => {
  console.error(JSON.stringify({ ...status, failed: true }));
  process.exitCode = 1;
});
