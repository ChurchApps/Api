// All mutations are made by the single owning worker while the tenant is fenced.
// A live file takes precedence if a crash leaves both it and the receipt.
const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");
const { snapshot, verify, idPattern, restoreInBackground, prepareViewInBackground } = require("./lifecycle.cjs");
const s3 = require("./s3-backup.cjs");

function sync(dir) {
  const fd = fs.openSync(dir, "r");
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
function inspect(file, church) {
  const db = new DatabaseSync(file, { readOnly: true });
  try { verify(db, church); } finally { db.close(); }
}
function coldStorage(root, backups, desired, io = s3) {
  const views = new Map();
  const marker = id => path.join(root, id + ".cold");
  const live = id => path.join(root, id + ".sqlite");
  function state(id) {
    if (typeof id !== "string" || !idPattern.test(id)) throw Error("Invalid church");
    if (!fs.existsSync(marker(id))) return;
    const record = JSON.parse(fs.readFileSync(marker(id), "utf8"));
    if (record.church !== id || !/^[a-f0-9]{64}$/.test(record.digest)) throw Error("Invalid archive receipt");
    return record;
  }
  function frozen(id) {
    if (fs.existsSync(live(id))) return false;
    const receipt = state(id);
    return !!receipt && !receipt.active;
  }
  function discard(id) {
    const view = views.get(id);
    if (view) {
      clearTimeout(view.timer);
      views.delete(id);
      fs.rmSync(view.file, { force: true });
    }
  }
  async function download(id, record, viewOnly = false) {
    const file = path.join(root, ".cold-view-" + randomUUID());
    try {
      await io.fetchArchive(file, id, record.digest);
      // A public view verifies the full file on its preparation thread.
      if (!viewOnly) inspect(file, id);
      return file;
    } catch (error) {
      fs.rmSync(file, { force: true });
      throw error;
    }
  }
  async function view(id) {
    const record = state(id);
    if (!record || !frozen(id)) throw Error("Church is not archived");
    if (!views.has(id)) {
      // Bound both concurrent downloads and temporary files across crawlers.
      if (views.size >= 16) {
        const oldest = Array.from(views).find(([, entry]) => entry.file);
        if (!oldest) throw Error("Archive cache is busy");
        discard(oldest[0]);
      }
      const entry = {};
      entry.ready = download(id, record, true).then(async file => {
        // Migrate only a private disposable view. Never rewrite the S3
        // object, its verified digest, or the bytes used for reactivation.
        const temp = path.join(root, ".cold-view-" + randomUUID());
        try {
          const result = await prepareViewInBackground(file, id, desired, temp);
          if (result.changed) fs.renameSync(temp, file);
        } catch (error) {
          fs.rmSync(file, { force: true });
          fs.rmSync(temp, { force: true });
          throw error;
        }
        entry.file = file;
        entry.timer = setTimeout(() => discard(id), 120000).unref();
        return file;
      }).catch(error => { views.delete(id); throw error; });
      views.set(id, entry);
    }
    return views.get(id).ready;
  }
  async function archive(id, token) {
    const previous = state(id);
    if (previous && !fs.existsSync(live(id))) {
      if (previous.active) throw Error("Missing active church file");
      if (previous.token !== token) throw Error("Archive generation mismatch");
      return previous.digest;
    }
    if (previous?.token === token && previous.active) throw Error("Retired archive generation");
    const target = live(id);
    if (!fs.lstatSync(target).isFile()) throw Error("Invalid church file");
    const dir = path.join(root, ".cold-copy-" + randomUUID());
    fs.mkdirSync(dir, { mode: 0o700 });
    try {
      // Close/checkpoint WAL under the worker fence. A read-only backup of a
      // WAL database can itself recreate empty -wal and -shm sidecars.
      const db = new DatabaseSync(target);
      try {
        if (db.prepare("PRAGMA journal_mode=DELETE").get().journal_mode !== "delete") throw Error("Archive checkpoint busy");
      } finally { db.close(); }
      const file = await snapshot(target, id, dir, "periodic");
      const digest = await io.putArchive(file, id);
      const record = { church: id, digest, token };
      const checked = await download(id, record);
      fs.unlinkSync(checked);
      for (const suffix of ["-wal", "-shm", "-journal"]) {
        if (fs.existsSync(target + suffix)) throw Error("Church has active SQLite sidecars");
      }
      s3.writeReceipt(marker(id), record);
      fs.unlinkSync(target);
      sync(root);
      // Only replaceable local periodic copies can be discarded. Preserve
      // pre-restore, pre-upgrade, transfer and manual recovery files.
      const periodic = path.join(backups, id);
      if (fs.existsSync(periodic) && fs.lstatSync(periodic).isDirectory()) {
        for (const name of fs.readdirSync(periodic)) {
          if (/^\d{8}T\d{6}\.\d{3}Z-periodic-[a-f0-9-]{36}\.sqlite$/.test(name)) fs.unlinkSync(path.join(periodic, name));
        }
      }
      return digest;
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }
  async function reactivate(id, token, digest) {
    const record = state(id);
    if (record && record.token !== token && !fs.existsSync(live(id))) throw Error("Archive generation mismatch");
    if (!fs.existsSync(live(id))) {
      if (record?.active) throw Error("Missing active church file");
      // A replacement host can reconstruct the receipt from the directory.
      if (!record && !digest) throw Error("No verified archive receipt");
      if (record && digest && record.digest !== digest) throw Error("Archive checksum changed");
      const file = await download(id, record || { digest });
      try { await restoreInBackground(root, backups, desired, id, file); }
      finally { fs.rmSync(file, { force: true }); }
    }
    inspect(live(id), id);
    discard(id);
    s3.writeReceipt(marker(id), { church: id, token, digest: record?.digest || digest || "0".repeat(64), active: true });
  }
  return { archive, reactivate, frozen, view, state };
}
module.exports = { coldStorage };
