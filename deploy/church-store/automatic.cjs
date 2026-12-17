// Only the volume owner schedules work. The child never publishes a prepared
// database until the owner has fenced the church and evicted its cached handle.
const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { Worker, parentPort, workerData } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");
const life = require("./lifecycle.cjs");
const sidecars = ["-journal", "-wal", "-shm"];
const pilot = process.env.STORE_SINGLE_PILOT;
const hosted = Boolean(process.env.STORE_BACKUP_STAGE);
const temporary = /^\.upgrade-[a-f0-9-]{36}(?:-journal|-wal|-shm)?$/;

// A crash may leave an unpublished copy or a private snapshot scratch
// directory. Cleanup runs before readers start and only under lockStore().
function cleanup(root, backups) {
  for (const dir of new Set([root, backups])) {
    if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) continue;
    for (const name of fs.readdirSync(dir)) {
      const file = path.join(dir, name);
      if (dir === root && temporary.test(name) && fs.lstatSync(file).isFile()) fs.unlinkSync(file);
      if (!/^\.prepare-[A-Za-z0-9]{6}$/.test(name) || !fs.lstatSync(file).isDirectory()) continue;
      for (const church of fs.readdirSync(file, { withFileTypes: true })) {
        if (!church.isDirectory() || !life.idPattern.test(church.name)) continue;
        const scratch = path.join(file, church.name);
        for (const copy of fs.readdirSync(scratch, { withFileTypes: true })) {
          if (copy.isFile() && /^\.?\d{8}T\d{6}\.\d{3}Z-pre-upgrade-[a-f0-9-]{36}\.sqlite(?:-shm|-wal|-journal)?$/.test(copy.name))
            fs.unlinkSync(path.join(scratch, copy.name));
        }
        if (!fs.readdirSync(scratch).length) fs.rmdirSync(scratch);
      }
      if (!fs.readdirSync(file).length) fs.rmdirSync(file);
    }
  }
}

function sync(file) {
  const fd = fs.openSync(file, "r");
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function regular(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1) throw Error("Unexpected database file");
  return stat;
}

function checkSpace(root, backups, bytes) {
  // Estimate headroom for the retained backup, working copy, journal and sort.
  for (const dir of [root, fs.existsSync(backups) ? backups : path.dirname(backups)]) {
    const { bavail, bsize, blocks } = fs.statfsSync(dir);
    const floor = hosted ? Math.max(1024 ** 3, blocks * bsize / 10) : 64 * 1024 ** 2;
    if (bavail * bsize < bytes * 5 + floor) throw Error("Low free space");
  }
}

function authorize() {
  return new Promise(resolve => {
    parentPort.once("message", value => resolve(value === "publish"));
    parentPort.postMessage("ready");
  });
}

async function run({ root, backups, church, desired, required, cancelled, temp }) {
  const target = path.join(root, church + ".sqlite");
  const original = regular(target);
  let size = original.size;
  for (const suffix of sidecars) {
    if (fs.lstatSync(target + suffix, { throwIfNoEntry: false })) size += regular(target + suffix).size;
  }
  if (required) {
    if (hosted && !process.env.STORE_S3_BUCKET) throw Error("Missing operational bucket");
    checkSpace(root, backups, size);
    await life.migrate(target, church, desired, backups);
    return "upgraded";
  }
  let guard = new DatabaseSync(target);
  try {
    guard.exec("PRAGMA trusted_schema=OFF");
    const options = { indexes: true };
    if (!life.pendingUpgrade(guard, church, desired, options)) return "current";
    if (hosted && !process.env.STORE_S3_BUCKET) throw Error("Missing operational bucket");
    checkSpace(root, backups, size);
    // Holding this same connection through the fence makes data_version
    // meaningful. File/WAL identity also catches replacement or checkpoint.
    const version = () => guard.prepare("PRAGMA data_version").get().data_version;
    const generation = version();
    const revision = () => life.revision(target, { guardedUpgrade: true });
    const before = revision();
    const current = () => !Atomics.load(cancelled, 0) && version() === generation && revision() === before;
    if (!current()) return "deferred";
    if (pilot === "Hchi650pfrH") {
      // Its import receipt pins the inode and birth time. Never replace it.
      if (!await authorize() || !current()) return "deferred";
      guard.close();
      guard = null;
      await life.migrate(target, church, desired, backups, life.schemaMigrations, { indexes: true });
      return "upgraded";
    }

    const prepared = await life.prepareUpgrade(target, church, desired, backups, temp, { ...options, current });
    if (!prepared.changed || !current()) return "deferred";
    const staged = regular(temp);
    if (original.dev !== staged.dev || staged.uid !== original.uid || staged.gid !== original.gid)
      throw Error("Unexpected staged ownership");
    fs.chmodSync(temp, original.mode & 0o777);
    sync(temp);
    if (!await authorize() || !current()) return "deferred";
    // No new requests, backup, archive or restore may enter this church now.
    // A crash before rename leaves the previous database. After it, the verified replacement.
    if (guard.prepare("PRAGMA journal_mode=DELETE").get().journal_mode !== "delete")
      throw Error("Could not checkpoint source");
    guard.close();
    guard = null;
    for (const file of [target, temp]) {
      for (const suffix of sidecars) {
        if (fs.lstatSync(file + suffix, { throwIfNoEntry: false })) throw Error("Unexpected sidecar");
      }
    }
    const source = regular(target);
    if (source.dev !== original.dev || source.ino !== original.ino) return "deferred";
    sync(target);
    sync(root);
    fs.renameSync(temp, target);
    sync(root);
    return "upgraded";
  } finally {
    guard?.close();
  }
}

if (require.main === module && parentPort) {
  run(workerData).then(value => parentPort.postMessage(value), error => {
    // Only fixed module names and numeric positions. Never include the error
    // text, SQL, tenant, file paths or credentials in maintenance diagnostics.
    const frames = [...String(error?.stack).matchAll(/\b(automatic|lifecycle|s3-backup)\.cjs:(\d+):/g)];
    const code = Number.isInteger(error?.errcode) ? error.errcode : 0;
    const frame = name => Number(frames.find(match => match[1] === name)?.[2]) || 0;
    console.error("Worker failure counters", code, frame("automatic"), frame("lifecycle"), frame("s3-backup"));
    parentPort.postMessage("failed");
  });
}

function child(data, publish) {
  const env = {};
  for (const key of ["STORE_INDEX_PHASE", "STORE_SINGLE_PILOT", "STORE_CANONICAL_CREATE",
    "STORE_BACKUP_STAGE", "STORE_S3_BUCKET", "STORE_ROLLING_BUCKET"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return new Promise(resolve => {
    const thread = new Worker(__filename, { env, execArgv: [], workerData: data });
    let result = "failed";
    thread.on("message", message => {
      if (message === "ready") {
        try { thread.postMessage(publish() ? "publish" : "discard"); }
        catch { void thread.terminate(); }
      } else if (["current", "deferred", "upgraded"].includes(message)) result = message;
    });
    thread.on("error", () => { result = "failed"; });
    // Keep the fence until the child and all of its handles have exited.
    thread.once("exit", code => resolve(code ? "failed" : result));
  });
}

function schedule({ root, backups, desired, duration, eligible, evict }) {
  const startup = duration("STORE_UPGRADE_START_MS", hosted ? 120000 : 2000);
  const interval = Math.max(process.env.STORE_BACKUP_STAGE === "production" ? 5000 : 1,
    duration("STORE_UPGRADE_INTERVAL_MS", hosted ? 30000 : 2000));
  const idle = duration("STORE_UPGRADE_IDLE_MS", hosted ? 120000 : 2000);
  const enabled = Boolean(desired && life.indexPhase === "all");
  const status = { enabled, mode: "on-access", active: false, checked: 0, upgraded: 0, current: 0, deferred: 0, failed: 0,
    retries: 0, unresolved: 0, persistent: 0, remaining: 0, passes: 0 };
  const failures = new Map();
  const args = { root, backups, desired };
  // Only verified, accessed files enter this queue. A restart simply leaves
  // their durable index receipts pending until the next access.
  const queue = new Map();
  let available = performance.now() + startup;
  let timer, wakeAt = Infinity, running = false;
  let job;
  const waiting = [];
  let urgent = 0;

  function wake(at) {
    at = Math.max(at, available);
    if (running || at >= wakeAt) return;
    clearTimeout(timer);
    wakeAt = at;
    timer = setTimeout(tick, Math.max(1, Math.ceil(at - performance.now()))).unref();
  }

  function enqueue(church) {
    if (!enabled || (pilot && pilot !== church) || queue.has(church)) return;
    const after = performance.now() + idle;
    queue.set(church, { after, retry: false });
    status.remaining = queue.size;
    wake(after);
  }

  function touch(church) {
    const item = queue.get(church);
    if (item) item.after = performance.now() + (item.retry ? Math.min(idle, 5000) : idle);
    if (job?.church !== church) return;
    if (job.fenced) return job.done.promise;
    // Even a read cancels preparation. This covers future write paths too.
    Atomics.store(job.cancelled, 0, 1);
  }

  function forget(church) {
    queue.delete(church);
    status.remaining = queue.size;
    record(church, false);
  }

  function record(church, failed) {
    if (failed) {
      const previous = failures.get(church);
      const delay = Math.min(86400000, (previous?.delay || Math.max(30000, interval)) * 2);
      const count = (previous?.count || 0) + 1;
      failures.set(church, { delay, until: performance.now() + delay, count });
      status.failed++;
      if (count === 3) status.persistent++;
      console.error("Automatic church schema maintenance failed", { consecutive: count });
    } else {
      if (failures.get(church)?.count >= 3) status.persistent--;
      failures.delete(church);
    }
    status.unresolved = failures.size;
  }

  async function attempt(church) {
    const temp = path.join(root, ".upgrade-" + randomUUID());
    const cancelled = new Int32Array(new SharedArrayBuffer(4));
    job = { church, cancelled, done: Promise.withResolvers(), fenced: false };
    status.active = true;
    try {
      return await child({ ...args, church, temp, cancelled }, () => {
        if (Atomics.load(cancelled, 0) || urgent || !eligible(church)) return false;
        job.fenced = true;
        evict(church);
        return true;
      });
    } finally {
      try {
        await Promise.all(["", ...sidecars].map(suffix => fs.promises.rm(temp + suffix, { force: true })));
      } finally {
        status.active = urgent > 0;
        job.done.resolve();
        job = null;
      }
    }
  }

  async function tick() {
    running = true;
    wakeAt = Infinity;
    let next = Infinity;
    try {
      if (urgent) {
        next = performance.now() + interval;
        return;
      }
      for (const [church, item] of queue) {
        const due = Math.max(item.after, failures.get(church)?.until ?? 0);
        if (due > performance.now()) {
          next = Math.min(next, due);
          continue;
        }
        let outcome;
        try {
          if (!eligible(church)) {
            item.after = performance.now() + interval;
            next = Math.min(next, item.after);
            item.retry = true;
            status.deferred++;
            continue;
          }
          if (item.retry) status.retries++;
          outcome = await attempt(church);
          status.checked++;
        } catch {
          outcome = "failed";
        }
        if (outcome === "failed") record(church, true);
        else status[outcome]++;
        if (outcome === "current" || outcome === "upgraded") forget(church);
        else {
          item.retry = true;
          // A busy or failing church must not starve other active churches.
          queue.delete(church);
          queue.set(church, item);
        }
        available = performance.now() + interval;
        next = available;
        return;
      }
    } finally {
      running = false;
      if (queue.size) wake(next);
      else status.passes++;
    }
  }

  return {
    status,
    touch,
    enqueue,
    busy: church => job?.church === church,
    forget,
    async required(church) {
      urgent++;
      status.active = true;
      try {
        // Per-church deduplication lives in ensureCurrent. Allow a second
        // church to proceed even if a different required update waits on S3.
        if (urgent > 2) await new Promise(resolve => waiting.push(resolve));
        if (job?.church === church) await job.done.promise;
        if (failures.has(church)) status.retries++;
        if (await child({ ...args, church, required: true }) !== "upgraded") throw Error("Required schema upgrade failed");
        record(church, false);
      } catch (error) {
        record(church, true);
        throw error;
      } finally {
        urgent--;
        waiting.shift()?.();
        status.active = Boolean(job || urgent);
      }
    },
  };
}

module.exports = { schedule, cleanup };
