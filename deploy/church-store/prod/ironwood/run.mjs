import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { createHmac, randomBytes, createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";
import {
  S3Client,
  GetBucketVersioningCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
const [dir, Bucket, fn, action] = process.argv.slice(2);
const church = "Hchi650pfrH",
  worker = "api-Prod-ironwood-store";
const rollingBucket = "api-prod-church-rolling-428019619026-us-east-2";
const read = (name) => readFileSync(dir + "/" + name, "utf8").trim();
const write = (name, value) => writeFileSync(dir + "/" + name, JSON.stringify(value), { mode: 0o600 });
const aws = (...args) =>
  execFileSync("aws", args, {
    encoding: "utf8",
    env: { ...process.env, AWS_MAX_ATTEMPTS: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
const data = JSON.parse(read("input"));
const s3 = new S3Client({ region: "us-east-2", requestChecksumCalculation: "WHEN_REQUIRED" });
const sign = (key, body) => ({ body, mac: createHmac("sha256", read(key)).update(body).digest("hex") });
const stateKey = "/prod/ironwood/transfer";
function save(state) {
  write("state", state);
  aws(
    "ssm",
    "put-parameter",
    "--name",
    stateKey,
    "--type",
    "String",
    "--value",
    "file://" + dir + "/state",
    "--overwrite",
  );
}
function invoke(target, payload) {
  write("request", payload);
  const meta = JSON.parse(
    aws(
      "lambda",
      "invoke",
      "--function-name",
      target,
      "--qualifier",
      "1",
      "--cli-read-timeout",
      "460",
      "--payload",
      "fileb://" + dir + "/request",
      dir + "/reply",
    ),
  );
  assert(meta.StatusCode === 200 && !meta.FunctionError, "Function unavailable");
  const reply = JSON.parse(read("reply"));
  if (!reply.ok) {
    if (/^[a-zA-Z0-9_ .]{1,150}$/.test(reply.code))
      console.error("Stopped", String(reply.phase ?? "worker").slice(0, 20), reply.code);
    throw Error("Operation failed");
  }
  return reply;
}
const remote = (step, extra = {}) => invoke(fn, sign("secret", JSON.stringify({ ...data, step, ...extra })));
const direct = /^production\/churches\/Hchi650pfrH\/\d{8}T\d{6}\.\d{3}Z-[a-f0-9-]{36}(?:-retry-[a-f0-9-]{36})?\/Hchi650pfrH\.sqlite$/;
// Existing imported and frozen receipts must remain usable during an upgrade.
const workerKey = (key) => direct.test(key) || /^staging\/ironwood\/churches\/Hchi650pfrH\/[a-zA-Z0-9_.-]+\.sqlite$/.test(key);
function control(op, extra = {}) {
  const input = { op, church, ...extra };
  const reply = invoke(worker, sign("manager", JSON.stringify({ input, until: Date.now() + 25000 })));
  assert(
    reply.church === church &&
      /^[a-f0-9]{64}$/.test(reply.sha256) &&
      workerKey(reply.key),
  );
  return { key: reply.key, sha256: reply.sha256 };
}
async function link(Key, put = false) {
  const params = { Bucket, Key };
  const command = put
    ? new PutObjectCommand({ ...params, IfNoneMatch: "*", ServerSideEncryption: "AES256" })
    : new GetObjectCommand(params);
  const url = await getSignedUrl(s3, command, { expiresIn: 1200 });
  assert(new URL(url).origin === "https://" + Bucket + ".s3.us-east-2.amazonaws.com");
  return url;
}
async function source(receipt, workerSnapshot = true) {
  const { key: Key, sha256 } = receipt;
  assert(/^[a-f0-9]{64}$/.test(sha256));
  assert(
    workerSnapshot
      ? workerKey(Key)
      : /^staging\/[a-f0-9]{32}\/source\.sqlite$/.test(Key),
  );
  if (action === "preflight" && workerSnapshot) {
    assert(direct.test(Key), "Worker is still using the previous upload path");
    console.log("Confirmed direct worker receipt", Key);
  }
  const head = await s3.send(new HeadObjectCommand({ Bucket, Key, ChecksumMode: "ENABLED" }));
  assert(head.ServerSideEncryption === "AES256" && head.VersionId && head.ContentLength > 0);
  if (workerSnapshot) assert(head.ChecksumSHA256 === Buffer.from(sha256, "hex").toString("base64"));
  return { url: await link(Key), sha256 };
}
async function publicTree() {
  const res = await fetch("https://api.churchapps.org/attendance/servicetimes/public/" + church, {
    redirect: "error",
    signal: AbortSignal.timeout(30000),
  });
  assert(res.ok, "Public service tree unavailable");
  const rows = await res.json();
  assert(Array.isArray(rows) && rows.length > 0);
  function canonical(value) {
    if (Array.isArray(value))
      return value.map(canonical).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    if (value && typeof value === "object")
      return Object.fromEntries(
        Object.keys(value)
          .sort()
          .map((key) => [key, canonical(value[key])]),
      );
    return value;
  }
  return createHash("sha256")
    .update(JSON.stringify(canonical(rows)))
    .digest("hex");
}
async function audit() {
  const snapshot = await source(control("ironBackup"));
  assert(remote("audit", snapshot).engine === "sqlite2");
  webRead();
  console.log("Verified active SQLite placement, web credential read and restored a fresh encrypted worker snapshot");
}
function webRead() {
  const payload = JSON.stringify({
    input: {
      op: "query",
      church,
      module: "membership",
      sql: "SELECT COUNT(*) AS n FROM people WHERE churchId=?",
      args: [church],
    },
    until: Date.now() + 25000,
  });
  const people = invoke(worker, sign("auth", payload));
  assert(people.church === church && Number(people.rows?.[0]?.n) > 0);
}
async function auditRolling() {
  phase = "rolling backup configuration";
  const { Status } = await s3.send(new GetBucketVersioningCommand({ Bucket: rollingBucket }));
  assert(Status === undefined, "Rolling backup bucket must be unversioned");
  for (const kind of ["churches", "weekly"]) {
    phase = "rolling backup " + kind;
    const Key = "production/" + kind + "/" + church + ".sqlite";
    const get = new GetObjectCommand({ Bucket: rollingBucket, Key, ChecksumMode: "ENABLED" });
    const url = await getSignedUrl(s3, get, {
      expiresIn: 1200,
      unhoistableHeaders: new Set(["x-amz-checksum-mode"]),
    });
    const restored = remote("auditRolling", { url, kind });
    assert(restored.engine === "sqlite2" && Number.isSafeInteger(restored.bytes) && restored.bytes > 0);
    console.log("Verified encrypted rolling snapshot", Key, restored.bytes, "bytes");
  }
}
let phase = "preflight";
async function run() {
  assert(
    process.env.GITHUB_REF === "refs/heads/main" &&
      process.env.GITHUB_REPOSITORY === "ChurchApps/Api" &&
      (action === "verify" ? Bucket === rollingBucket : /^api-prod-church-storage-bucket-[a-z0-9]+$/.test(Bucket)),
  );
  if (action === "verify") {
    await auditRolling();
    phase = "live checks";
    webRead();
    await publicTree();
    console.log("Verified active SQLite placement, web credential read and public service tree");
    return;
  }
  const { engine } = remote("state");
  if (action === "preflight") {
    assert(engine === "sqlite2");
    await audit();
    await publicTree();
    return;
  }
  const state = JSON.parse(read("state"));
  if (action === "rollback") {
    assert(engine === "sqlite2" || (engine === "paused" && state.rollback));
    const before = state.rollback || (await publicTree());
    if (engine === "sqlite2") {
      state.rollback = before;
      save(state);
      remote("pauseSqlite");
      await delay(40000);
    }
    phase = "worker freeze";
    state.final = control("ironFreeze");
    save(state);
    const last = await source(state.final);
    phase = "restore MySQL";
    const restored = remote("restore", last);
    assert(restored.tables === 134 && remote("state").engine === "mysql");
    console.log(
      "Restored and verified",
      restored.rows,
      "rows across",
      restored.tables,
      "tables before republishing MySQL",
    );
    assert((await publicTree()) === before, "Public tree changed after rollback");
    return;
  }
  assert(action === "cutover" && !state.rollback);
  if (engine === "mysql") {
    assert(!state.imported && !state.retiring, "Another transfer exists");
    const test = remote("check");
    console.log("Checked", test.rows, "active rows and validated route ownership");
    state.before = await publicTree();
    state.token = randomBytes(16).toString("hex");
    save(state);
    phase = "pause";
    remote("pauseMysql");
    console.log("Paused Ironwood only. Draining prior requests");
    await delay(40000);
  } else if (engine === "sqlite2") {
    await audit();
    assert((await publicTree()) === state.before, "Public tree changed after switch");
    return;
  } else assert(engine === "paused" && state.before);
  assert(/^[a-f0-9]{32}$/.test(state.token));
  if (!state.source) {
    phase = "verified source export";
    const key = "staging/" + state.token + "/source.sqlite";
    try {
      const result = remote("export", { url: await link(key, true) });
      state.source = { key, sha256: result.sha256 };
      save(state);
      console.log("Encrypted source backup created and verified for", result.rows, "rows");
    } catch (error) {
      if (!state.imported && !state.retiring) {
        remote("cancelUnpublished");
        console.log("Resumed MySQL before any retirement");
      }
      throw error;
    }
  }
  if (!state.imported) {
    phase = "import";
    state.imported = control("ironImport", await source(state.source, false));
    save(state);
  }
  const snapshot = await source(state.imported);
  if (!state.retiring) {
    phase = "worker snapshot comparison";
    const checked = remote("verify", snapshot);
    assert(checked.tables === 134 && checked.rows > 0);
    console.log("Verified snapshot from the live worker against every MySQL row");
    state.retiring = true;
    save(state);
  }
  phase = "retire and publish";
  const result = remote("retire", snapshot);
  assert(result.tables === 134 && remote("state").engine === "sqlite2");
  console.log("Published SQLite after verifying retirement of", result.rows, "rows in", result.tables, "tables");
  phase = "live checks";
  await audit();
  assert((await publicTree()) === state.before, "Public service data differs");
  console.log("Ironwood public service times match the original MySQL response");
}
try {
  await run();
} catch (e) {
  console.error("Ironwood operation stopped during", phase, /^[a-zA-Z0-9_]+$/.test(e.name) ? e.name : "Error");
  process.exitCode = 1;
}
