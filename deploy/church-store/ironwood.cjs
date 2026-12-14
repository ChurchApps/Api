const { createHash, randomUUID } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { Transform } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const { DatabaseSync } = require("node:sqlite");
const { planUpgrade, schemaMigrations, snapshot, verify } = require("./lifecycle.cjs");
const s3 = require("./s3-backup.cjs");

const church = "Hchi650pfrH";
const sourceUrl = /^https:\/\/api-prod-church-storage-bucket-[a-z0-9]+\.s3\.us-east-2\.amazonaws\.com\/staging\/[a-f0-9]{32}\/source\.sqlite\?[^#\s]+$/;
const shaPattern = /^[a-f0-9]{64}$/;
const manifestSql = "CREATE TABLE manifest (church TEXT PRIMARY KEY, layout TEXT NOT NULL)";
const stat = (file) => fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });

function sync(file) {
  const fd = fs.openSync(file, "r");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function assertStandalone(file) {
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    if (stat(file + suffix)) throw Error("Unexpected SQLite sidecar");
  }
}

function validateSource(url, sha256) {
  if (typeof url !== "string" || !sourceUrl.test(url) || typeof sha256 !== "string" || !shaPattern.test(sha256))
    throw Error("Invalid Ironwood source");
  const query = new URL(url).searchParams;
  if (
    query.get("X-Amz-Algorithm") !== "AWS4-HMAC-SHA256" ||
    !shaPattern.test(query.get("X-Amz-Signature")) ||
    !query.has("X-Amz-Credential") ||
    !query.has("X-Amz-Date") ||
    !query.has("X-Amz-Expires") ||
    !query.has("X-Amz-SignedHeaders")
  ) throw Error("Expected a presigned Ironwood source");
}

async function download(file, url, sha256, layout) {
  const response = await fetch(url, { method: "GET", redirect: "error", signal: AbortSignal.timeout(120000) });
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel();
    throw Error("Ironwood source download failed");
  }
  const hash = createHash("sha256");
  const checksum = new Transform({
    transform(chunk, _encoding, callback) {
      hash.update(chunk);
      callback(null, chunk);
    },
  });
  await pipeline(response.body, checksum, fs.createWriteStream(file, { flags: "wx", mode: 0o600 }));
  if (hash.digest("hex") !== sha256) throw Error("Ironwood source checksum differs");
  // SQLite's read-only open skips CHECK constraints during integrity_check.
  const db = new DatabaseSync(file, { enableDoubleQuotedStringLiterals: false });
  try {
    db.exec("PRAGMA trusted_schema=OFF");
    if (db.prepare("PRAGMA journal_mode").get().journal_mode !== "delete")
      throw Error("Ironwood source must be a standalone SQLite file");
    if (db.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name='manifest'").get()?.sql !== manifestSql)
      throw Error("Invalid Ironwood manifest table");
    const meta = verify(db, church);
    if (meta.legacy || meta.version !== schemaMigrations.length || planUpgrade(church, meta.layout, layout))
      throw Error("Ironwood source does not match the current schema");
  } finally {
    db.close();
  }
  assertStandalone(file);
  sync(file);
}

function create(root, backups, layout) {
  const target = path.join(root, church + ".sqlite");
  const journal = path.join(root, "." + church + ".ironwood.json");
  let state;
  let unavailable = false;
  try {
    state = JSON.parse(fs.readFileSync(journal, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }

  function save(next) {
    const temp = journal + "." + randomUUID();
    try {
      fs.writeFileSync(temp, JSON.stringify(next), { flag: "wx", mode: 0o600, flush: true });
      fs.renameSync(temp, journal);
      try {
        sync(root);
      } catch (error) {
        unavailable = true;
        throw error;
      }
      state = next;
    } finally {
      fs.rmSync(temp, { force: true });
    }
  }

  function isImportedFile(file) {
    const actual = stat(file);
    return actual?.isFile() && actual.ino.toString() === state.ino && actual.birthtimeNs.toString() === state.birthtime;
  }

  function requireReady() {
    if (unavailable || !state?.initial.receipt || !isImportedFile(target))
      throw Error("Ironwood storage has no completed import");
  }

  function assertAvailable() {
    if (state?.freeze) throw Object.assign(Error("Ironwood storage is frozen"), { code: "STORE_PAUSED" });
    requireReady();
  }

  function beforeWrite() {
    if (!state.written) save({ ...state, written: true });
  }

  async function makeBackup(reason, phase) {
    if (phase && state[phase].receipt) return state[phase].receipt;
    const file = state[phase]?.snapshot
      ? path.join(backups, church, state[phase].snapshot)
      : await snapshot(target, church, backups, reason);
    if (phase && !state[phase].snapshot) save({ ...state, [phase]: { snapshot: path.basename(file) } });
    const receipt = await s3.upload(file, church);
    if (phase) save({ ...state, [phase]: { receipt } });
    return receipt;
  }

  async function importSource({ url, sha256 }) {
    validateSource(url, sha256);
    if (!layout) throw Error("Ironwood import requires STORE_LAYOUT");
    if (state?.freeze || state?.written || (state && state.sourceSha256 !== sha256))
      throw Error("Ironwood already has an import");
    if (!state) {
      if (stat(target)) throw Error("Ironwood storage already exists");
      assertStandalone(target);
      const staged = "." + church + "-import-" + randomUUID();
      const file = path.join(root, staged);
      try {
        await download(file, url, sha256, layout);
        const { ino, birthtimeNs } = stat(file);
        // Save the identity before linking so a restart can recognize the same file.
        save({ sourceSha256: sha256, staged, ino: ino.toString(), birthtime: birthtimeNs.toString(), initial: {} });
      } finally {
        if (!state && !unavailable) fs.rmSync(file, { force: true });
        for (const suffix of ["-wal", "-shm", "-journal"]) fs.rmSync(file + suffix, { force: true });
      }
    }
    const staged = path.join(root, state.staged);
    if (!isImportedFile(target)) {
      if (stat(target) || state.initial.snapshot || state.initial.receipt || !isImportedFile(staged))
        throw Error("Ironwood import cannot install on this worker");
      assertStandalone(target);
      fs.linkSync(staged, target);
    }
    sync(root);
    fs.rmSync(staged, { force: true });
    return makeBackup("iron-import", "initial");
  }

  async function operate(input) {
    if (unavailable || !process.env.STORE_S3_BUCKET) throw Error("Ironwood backup storage is unavailable");
    if (input.op === "ironImport") return importSource(input);
    requireReady();
    if (input.op === "ironFreeze") {
      // Fence writes durably even if snapshotting or uploading must be retried.
      if (!state.freeze) save({ ...state, freeze: {} });
      return makeBackup("iron-freeze", "freeze");
    }
    assertAvailable();
    return makeBackup("iron-backup");
  }

  return {
    assertAvailable,
    beforeWrite,
    operate,
    skipBackup: (candidate) => candidate !== church || unavailable || !state?.initial.receipt || Boolean(state.freeze),
  };
}

module.exports = { create };
