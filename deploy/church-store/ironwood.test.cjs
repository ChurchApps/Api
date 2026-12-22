const assert = require("node:assert/strict");
const childProcess = require("node:child_process");
const { createHash } = require("node:crypto");
const { once } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { test } = require("node:test");
const { createTables, initializeSchema } = require("./lifecycle.cjs");

const church = "Hchi650pfrH";
const other = "CHU00000001";
const bucket = "api-prod-church-storage-bucket-local";
const url = `https://${bucket}.s3.us-east-2.amazonaws.com/staging/${"a".repeat(32)}/source.sqlite?` +
  `X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=${"f".repeat(64)}` +
  "&X-Amz-Credential=test&X-Amz-Date=20261213T000000Z&X-Amz-Expires=600&X-Amz-SignedHeaders=host";
const layout = [{
  module: "membership",
  name: "people",
  columns: [
    { name: "id", kind: "varchar", pk: true },
    { name: "churchId", kind: "varchar" },
    { name: "name", kind: "varchar" },
    { name: "bytes", kind: "blob" },
  ],
  indexes: [{ columns: ["name"] }],
}];
const digest = (bytes, encoding = "hex") => createHash("sha256").update(bytes).digest(encoding);
const loadWorker = () => {
  for (const file of ["./store.cjs", "./ironwood.cjs", "./s3-backup.cjs"]) delete require.cache[require.resolve(file)];
  return require("./store.cjs");
};

function setup(t, pilot = church) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ironwood-store-"));
  const root = path.join(dir, "data");
  const manifest = path.join(dir, "layout.json");
  fs.mkdirSync(root);
  fs.writeFileSync(manifest, JSON.stringify(layout));
  const env = {
    STORE_DIR: root,
    STORE_BACKUPS: path.join(root, "backups"),
    STORE_LAYOUT: manifest,
    STORE_SINGLE_PILOT: pilot,
    STORE_S3_BUCKET: bucket,
    HOST: "127.0.0.1",
  };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(dir, { force: true, recursive: true });
  });
  return { dir, target: path.join(root, church + ".sqlite"), env };
}

function source(dir, { tenant = church, tables = layout, legacy, corrupt } = {}) {
  const file = path.join(dir, "source.sqlite");
  fs.rmSync(file, { force: true });
  const db = new DatabaseSync(file);
  try {
    db.exec("CREATE TABLE manifest (church TEXT PRIMARY KEY, layout TEXT NOT NULL)");
    db.prepare("INSERT INTO manifest VALUES (?, ?)").run(tenant, JSON.stringify(tables));
    createTables(db, tenant, tables);
    if (!legacy) initializeSchema(db);
    if (corrupt) db.exec("PRAGMA ignore_check_constraints=ON");
    const insert = db.prepare("INSERT INTO membership_people VALUES (?, ?, ?, ?)");
    insert.run("first", corrupt ? other : tenant, "áßβ", Buffer.from([0, 255, 17]));
    insert.run("second", tenant, null, Buffer.from("embedded\u0000byte"));
  } finally {
    db.close();
  }
  return fs.readFileSync(file);
}

function rows(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare("SELECT * FROM membership_people ORDER BY id").all();
  } finally {
    db.close();
  }
}

function mockS3(t, fail = () => false) {
  const objects = new Map();
  t.mock.method(childProcess, "execFile", (command, args, _opts, callback) => {
    const arg = (name) => args[args.indexOf(name) + 1];
    const key = arg("--key");
    assert.equal(command, "/usr/bin/aws");
    assert.equal(arg("--bucket"), bucket);
    assert.match(key, /^production\/churches\/Hchi650pfrH\/\d{8}T\d{6}\.\d{3}Z-[a-f0-9-]{36}(?:-retry-[a-f0-9-]{36})?\/Hchi650pfrH\.sqlite$/);
    assert.ok(!objects.has(key));
    if (fail(key, arg("--body"))) return callback(Error("S3 unavailable"));
    const bytes = fs.readFileSync(arg("--body"));
    assert.equal(arg("--checksum-sha256"), digest(bytes, "base64"));
    objects.set(key, bytes);
    callback(null, JSON.stringify({ ChecksumSHA256: digest(bytes, "base64") }));
  });
  return objects;
}

test("only the exact Ironwood worker and a mutually authenticated caller can use Ironwood operations", async (t) => {
  setup(t, "2ZSd14aDYE4");
  const { execute: otherPilot } = loadWorker();
  await assert.rejects(otherPilot({ church: "2ZSd14aDYE4", op: "ironBackup" }, true), /dedicated mTLS/);
  delete process.env.STORE_SINGLE_PILOT;
  await assert.rejects(loadWorker().execute({ church, op: "ironBackup" }, true), /dedicated mTLS/);
  process.env.STORE_SINGLE_PILOT = church;
  const { execute, serverForWorker } = loadWorker();
  await assert.rejects(execute({ church: other, op: "ironBackup" }, true), /Wrong pilot/);
  await assert.rejects(execute({ church, op: "create", layout }), /dedicated import/);
  await assert.rejects(execute({ church, op: "ironBackup" }), /dedicated mTLS/);
  const server = serverForWorker();
  t.after(() => server.close());
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const endpoint = `http://127.0.0.1:${server.address().port}/v1`;
  const post = async (op) => (await fetch(endpoint, { method: "POST", body: JSON.stringify({ church, op }) })).json();
  assert.equal((await post("health")).ok, true);
  assert.deepEqual(await post("ironBackup"), { ok: false, code: "SQLITE_ERROR" });
});

test("import rejects unsuitable sources and never replaces an existing file", async (t) => {
  const { dir, target } = setup(t);
  const { execute } = loadWorker();
  let bytes = source(dir);
  const fetch = t.mock.method(globalThis, "fetch", async (_url, options) => {
    assert.equal(options.method, "GET");
    assert.equal(options.redirect, "error");
    return new Response(bytes);
  });
  const run = (sourceUrl = url, sha256 = digest(bytes)) => execute({ church, op: "ironImport", url: sourceUrl, sha256 }, true);
  for (const invalidUrl of [
    url.replace("https:", "http:"), url.replace(bucket, "different-bucket"),
    url.replace("/source.sqlite", "/sub/../source.sqlite"), url.replace(".com/", ".com:444/"), url.split("?")[0],
  ]) await assert.rejects(run(invalidUrl), /Invalid Ironwood source/);
  assert.equal(fetch.mock.callCount(), 0);
  await assert.rejects(run(url, "0".repeat(64)), /checksum differs/);
  for (const [variant, error] of [
    [{ tenant: other }, /Church mismatch/],
    [{ legacy: true }, /current schema/],
    [{ tables: [{ ...layout[0], indexes: [] }] }, /current schema/],
    [{ corrupt: true }, /integrity check/],
  ]) {
    bytes = source(dir, variant);
    await assert.rejects(run(), error);
    assert.ok(!fs.existsSync(target));
  }
  fs.writeFileSync(target, "existing production data");
  await assert.rejects(run(), /already exists/);
  assert.equal(fs.readFileSync(target, "utf8"), "existing production data");
});

test("import resumes after an upload failure, backs up identical data, and seals retries before commits", async (t) => {
  const { dir, target } = setup(t);
  let { execute } = loadWorker();
  const bytes = source(dir);
  const expectedRows = rows(path.join(dir, "source.sqlite"));
  const get = t.mock.method(globalThis, "fetch", async () => new Response(bytes));
  let fail = true;
  const objects = mockS3(t, () => fail);
  const upload = () => execute({ church, op: "ironImport", url, sha256: digest(bytes) }, true);
  const query = (sql, tx) => execute({ church, op: "query", module: "membership", sql, args: [], tx });
  await assert.rejects(upload(), /upload failed/);
  assert.equal(digest(fs.readFileSync(target)), digest(bytes));
  await assert.rejects(query("SELECT * FROM people"), /no completed import/);
  execute = loadWorker().execute;
  fail = false;
  const first = await upload();
  assert.equal(get.mock.callCount(), 1);
  assert.equal(first.sha256, digest(objects.get(first.key)));
  assert.ok(first.key.endsWith("/" + church + ".sqlite"));
  await query("SELECT * FROM people");
  const copy = await execute({ church, op: "ironBackup" }, true);
  assert.notEqual(first.key, copy.key);
  const downloaded = path.join(dir, "snapshot.sqlite");
  fs.writeFileSync(downloaded, objects.get(copy.key));
  assert.deepEqual(rows(downloaded), expectedRows);
  assert.equal(copy.sha256, digest(fs.readFileSync(downloaded)));
  const begin = async () => (await execute({ church, op: "begin" })).id;
  const rolledBack = await begin();
  await query("DELETE FROM people", rolledBack);
  await execute({ church, op: "rollback", tx: rolledBack });
  assert.deepEqual(await upload(), first);
  const committed = await begin();
  await query("UPDATE people SET name='committed' WHERE id='first'", committed);
  await execute({ church, op: "commit", tx: committed });
  execute = loadWorker().execute;
  await assert.rejects(upload(), /already has an import/);
  assert.equal(rows(target)[0].name, "committed");
  assert.equal(get.mock.callCount(), 1);
});

test("restart can finish an import interrupted before linking the validated database", async (t) => {
  const { dir, target } = setup(t);
  const { execute } = loadWorker();
  const bytes = source(dir);
  const get = t.mock.method(globalThis, "fetch", async () => new Response(bytes));
  const objects = mockS3(t);
  const realLink = fs.linkSync;
  const link = t.mock.method(fs, "linkSync", (from, to) => {
    if (to === target) throw Error("interrupted before link");
    return realLink(from, to);
  });
  const request = { church, op: "ironImport", url, sha256: digest(bytes) };
  await assert.rejects(execute(request, true), /interrupted before link/);
  assert.ok(!fs.existsSync(target));
  link.mock.restore();
  const { execute: restarted } = loadWorker();
  await assert.rejects(restarted({ ...request, sha256: "0".repeat(64) }, true), /already has an import/);
  const receipt = await restarted(request, true);
  assert.equal(digest(fs.readFileSync(target)), digest(bytes));
  assert.equal(receipt.sha256, digest(objects.get(receipt.key)));
  assert.equal(get.mock.callCount(), 1);
});

test("freeze survives restart and retries return the confirmed snapshot receipt", async (t) => {
  const { dir, env } = setup(t);
  let { execute } = loadWorker();
  const bytes = source(dir);
  t.mock.method(globalThis, "fetch", async () => new Response(bytes));
  let fail = true;
  const objects = mockS3(t, (_, file) => fail && file.includes("-iron-freeze-"));
  await execute({ church, op: "ironImport", url, sha256: digest(bytes) }, true);
  const freeze = { church, op: "ironFreeze" };
  const tx = (await execute({ church, op: "begin" })).id;
  await assert.rejects(execute(freeze, true), /busy/);
  await execute({ church, op: "rollback", tx });
  await assert.rejects(execute(freeze, true), /upload failed/);
  execute = loadWorker().execute;
  await assert.rejects(execute({ church, op: "begin" }), { code: "STORE_PAUSED" });
  fail = false;
  const receipt = await execute(freeze, true);
  assert.ok(receipt.key.endsWith("/" + church + ".sqlite"));
  assert.equal(receipt.sha256, digest(objects.get(receipt.key)));
  const restarted = childProcess.spawnSync(process.execPath, ["-e", `
    const assert = require('node:assert/strict');
    const { execute } = require('./store.cjs');
    (async () => {
      await assert.rejects(execute({church:'${church}',op:'begin'}), {code:'STORE_PAUSED'});
      assert.deepEqual(await execute(${JSON.stringify(freeze)}, true), ${JSON.stringify(receipt)});
    })().catch((error) => { console.error(error); process.exitCode = 1; });
  `], { cwd: __dirname, env: { ...process.env, ...env }, encoding: "utf8", timeout: 5000 });
  assert.equal(restarted.status, 0, restarted.error || restarted.stderr);
  assert.equal(objects.size, 2);
});

test("direct periodic retries keep the immutable filename and verify the saved receipt", async (t) => {
  const { env } = setup(t);
  loadWorker();
  const { upload, uploaded } = require("./s3-backup.cjs");
  const dir = path.join(env.STORE_BACKUPS, church);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "20261213T142000.123Z-periodic-4b95bde2-306b-4c0e-8f61-7e0c7b1b321f.sqlite");
  fs.writeFileSync(file, "snapshot");
  const attempts = [];
  t.mock.method(childProcess, "execFile", (_command, args, _opts, callback) => {
    attempts.push(args[args.indexOf("--key") + 1]);
    if (attempts.length === 1) return callback(Error("(PreconditionFailed)"));
    callback(null, JSON.stringify({ ChecksumSHA256: digest("snapshot", "base64") }));
  });
  const result = await upload(file, church);
  assert.match(attempts[0], /^production\/churches\/Hchi650pfrH\/20261213T142000\.123Z-[a-f0-9-]{36}\/Hchi650pfrH\.sqlite$/);
  assert.match(result.key, /-retry-[a-f0-9-]{36}\/Hchi650pfrH\.sqlite$/);
  assert.equal(uploaded(file), true);
  assert.deepEqual(await upload(file, church), result);
  await assert.rejects(upload(file, other), /Invalid church snapshot path/);
  assert.equal(attempts.length, 2);
});

test("the worker role and private S3 endpoint permit the same ID-based production upload", () => {
  const destination = "/production/churches/" + church + "/*/" + church + ".sqlite";
  const role = fs.readFileSync(path.join(__dirname, "prod/ironwood/access.yaml"), "utf8");
  const network = fs.readFileSync(path.join(__dirname, "prod/storage.yaml"), "utf8");
  assert.ok(role.includes("arn:aws:s3:::${Bucket}" + destination + "'"));
  assert.ok(network.includes("${Bucket.Arn}" + destination + "'"));
  for (const folder of ["churches", "weekly", "biweekly"]) {
    const key = "api-prod-church-rolling-${AWS::AccountId}-${AWS::Region}/production/" + folder + "/" + church + ".sqlite";
    assert.ok(role.includes(key) && network.includes(key));
  }
  assert.doesNotMatch(role, /staging\/|s3:(?:List|Delete)/);
  assert.deepEqual(role.match(/s3:[A-Za-z]+/g), ["s3:PutObject", "s3:GetObject"]);
  // The only readable key is the weekly copy that moves to the two-week slot.
  const reads = role.split("Action: s3:GetObject")[1].split("  Profile:")[0];
  assert.deepEqual(reads.match(/\S+\.sqlite/g), [
    "'arn:aws:s3:::api-prod-church-rolling-${AWS::AccountId}-${AWS::Region}/production/weekly/" + church + ".sqlite"]);
});
