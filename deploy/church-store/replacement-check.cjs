// Runs on a blank replacement disk with no live church store or AWS credentials.
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { createHash } = require("node:crypto");
const { readdirSync, readFileSync, writeFileSync } = require("node:fs");
const { createServer } = require("node:net");
const { join, isAbsolute } = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { setTimeout: delay } = require("node:timers/promises");
const { physical, restore, verify } = require("./lifecycle.cjs");

const idPattern = /^DRL[A-Za-z0-9_-]{8}$/;
const shaPattern = /^[a-f0-9]{64}$/;
const snapshotName = /^\d{8}T\d{6}\.\d{3}Z-drill-[a-f0-9-]{36}\.sqlite$/;
const originalTimeName = "Sunday 9 AM (SQLite update)";
const replacementTimeName = "Sunday 9 AM (replacement write)";
const quoted = (name) => "`" + name + "`";

function checkReceipt(receipt) {
  assert(typeof receipt?.church === "string" && idPattern.test(receipt.church), "Expected a disposable drill church");
  assert(typeof receipt.sha256 === "string" && shaPattern.test(receipt.sha256), "Expected a snapshot SHA-256");
  const prefix = "churches/" + receipt.church + "/";
  assert(
    typeof receipt.key === "string" && receipt.key.startsWith(prefix) && snapshotName.test(receipt.key.slice(prefix.length)),
    "Expected a snapshot key scoped to the drill church",
  );
  const ids = [receipt.church, receipt.timeId, receipt.rolePermissionId, receipt.memberPermissionId];
  assert(ids.every((id) => typeof id === "string" && idPattern.test(id)) && new Set(ids).size === ids.length, "Invalid drill row identifiers");
  return receipt;
}

function orderedRows(rows, table) {
  return rows.map((row) => {
    assert(Object.keys(row).length === table.columns.length, "Unexpected replacement column count");
    return JSON.stringify(table.columns.map(({ name }) => {
      assert(Object.hasOwn(row, name), "Replacement query did not return every column");
      return row[name];
    }));
  }).sort();
}

function snapshotRows(snapshot, layout, church, version) {
  const rows = new Map();
  for (const table of layout) {
    const data = snapshot.prepare("SELECT * FROM " + quoted(physical(table.module, table.name, version))).all();
    assert(data.every((row) => row.churchId === church), "Snapshot contains another church");
    rows.set(table, data);
  }
  return rows;
}

function expectedChanges(rows, receipt) {
  function row(module, name, id) {
    const table = [...rows.keys()].find((table) => table.module === module && table.name === name);
    assert(table, "Snapshot is missing a required table");
    const record = rows.get(table).find((row) => row.id === id);
    assert(record, "Snapshot is missing a required drill row");
    return record;
  }
  const time = row("attendance", "serviceTimes", receipt.timeId);
  assert(time.name === originalTimeName, "Snapshot lacks the SQLite service-time change");
  const role = row("membership", "rolePermissions", receipt.rolePermissionId);
  assert(
    role.apiName === "AttendanceApi" && role.contentType === "Services" && role.action === "View",
    "Snapshot lacks the SQLite role permission change",
  );
  const member = row("membership", "memberPermissions", receipt.memberPermissionId);
  assert(member.contentType === "form" && member.action === "edit", "Snapshot lacks the SQLite member permission change");
  return time;
}

async function allocatePort() {
  const server = createServer();
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

async function startWorker(root, layoutFile, release) {
  const port = await allocatePort();
  const child = spawn(process.execPath, [join(__dirname, "store.cjs")], {
    env: {
      HOST: "127.0.0.1",
      PORT: String(port),
      STORE_DIR: root,
      STORE_LAYOUT: layoutFile,
      STORE_RELEASE: release,
      PATH: "/usr/bin:/bin",
    },
    stdio: "ignore",
  });
  const exited = new Promise((resolve) => {
    child.once("exit", resolve);
    child.once("error", resolve);
  });
  async function stop() {
    child.kill();
    await exited;
  }
  async function request(input) {
    const res = await fetch("http://127.0.0.1:" + port + "/v1", {
      method: "POST", body: JSON.stringify(input), signal: AbortSignal.timeout(5000),
    });
    assert(res.ok, "Replacement HTTP request failed");
    const reply = await res.json();
    assert(reply.ok, "Replacement worker rejected " + input.op);
    return reply;
  }
  try {
    let health;
    for (let attempt = 0; attempt < 60 && child.exitCode === null; attempt++) {
      try {
        health = await request({ op: "health" });
        break;
      } catch {
        await delay(250);
      }
    }
    assert(
      health?.version === 1 && health.engine === "sqlite" && health.release === release && health.offsite === false,
      "Replacement worker is unavailable or has an unexpected release/configuration",
    );
    return { request, stop, pid: child.pid };
  } catch (error) {
    await stop();
    throw error;
  }
}

async function compareWorker(worker, rows, church) {
  let count = 0;
  for (const [table, expected] of rows) {
    const reply = await worker.request({
      op: "query", church, module: table.module, sql: "SELECT * FROM " + quoted(table.name), args: [],
    });
    assert(reply.church === church && Array.isArray(reply.rows), "Unexpected replacement response");
    assert.deepEqual(
      orderedRows(reply.rows, table), orderedRows(expected, table), "Replacement rows differ for " + table.module + "." + table.name,
    );
    count += expected.length;
  }
  return count;
}

async function run(receipt, source, root, release) {
  checkReceipt(receipt);
  assert(shaPattern.test(release), "Missing replacement bundle digest");
  assert(isAbsolute(source) && isAbsolute(root) && readdirSync(root).length === 0, "Replacement disk must be empty");
  assert(createHash("sha256").update(readFileSync(source)).digest("hex") === receipt.sha256, "S3 snapshot checksum differs");

  const snapshot = new DatabaseSync(source, { readOnly: true, enableDoubleQuotedStringLiterals: false });
  let layout, rows;
  try {
    const meta = verify(snapshot, receipt.church);
    layout = meta.layout;
    rows = snapshotRows(snapshot, layout, receipt.church, meta.physicalVersion);
  } finally {
    snapshot.close();
  }
  const expectedTime = expectedChanges(rows, receipt);
  const layoutFile = join(root, "layout.json");
  await restore(root, join(root, "backups"), layout, receipt.church, source);
  writeFileSync(layoutFile, JSON.stringify(layout), { flag: "wx", mode: 0o600 });

  let worker = await startWorker(root, layoutFile, release);
  try {
    const rowCount = await compareWorker(worker, rows, receipt.church);
    const restoredPid = worker.pid;
    await worker.stop();
    worker = await startWorker(root, layoutFile, release);
    assert(worker.pid !== restoredPid, "Replacement worker did not restart");
    await compareWorker(worker, rows, receipt.church);

    const write = await worker.request({
      op: "query", church: receipt.church, module: "attendance",
      sql: "UPDATE serviceTimes SET name=? WHERE id=? AND churchId=? AND name=?",
      args: [replacementTimeName, receipt.timeId, receipt.church, originalTimeName],
    });
    assert(write.church === receipt.church && write.changes === 1, "Replacement worker did not commit a new write");
    expectedTime.name = replacementTimeName;
    await compareWorker(worker, rows, receipt.church);

    const writerPid = worker.pid;
    await worker.stop();
    worker = await startWorker(root, layoutFile, release);
    assert(worker.pid !== writerPid, "Replacement worker did not restart after the write");
    await compareWorker(worker, rows, receipt.church);
    return {
      ok: true, restored: true, restart: true, writePersisted: true, release,
      church: receipt.church, sha256: receipt.sha256, tables: rows.size, rows: rowCount,
    };
  } finally {
    await worker.stop();
  }
}

if (require.main === module) {
  const [receiptFile, source, root, release] = process.argv.slice(2);
  Promise.resolve()
    .then(() => run(JSON.parse(readFileSync(receiptFile, "utf8")), source, root, release))
    .then((report) => console.log(JSON.stringify(report)))
    .catch(() => {
      // Do not include the assertion's row values or database errors in the boot log.
      console.error("Replacement worker verification failed");
      process.exitCode = 1;
    });
}

module.exports = { checkReceipt, run };
