const assert = require("node:assert/strict");
const childProcess = require("node:child_process");
const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const { handler } = require("./bridge.cjs");
const { receiptPath, upload, uploaded } = require("./s3-backup.cjs");

function setEnv(t, name, value) {
  const original = process.env[name];
  process.env[name] = value;
  t.after(() => {
    if (original === undefined) delete process.env[name];
    else process.env[name] = original;
  });
}

test("the bridge pins worker calls to an address in the private subnet", async (t) => {
  setEnv(t, "WORKER_IP", "10.94.0.4");
  const event = { op: "health", host: "example.org" };
  const fetch = t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, "http://10.94.0.4:8080/v1");
    assert.deepEqual(JSON.parse(options.body), { op: "health" });
    assert.equal(options.redirect, "error");
    return Response.json({ ok: true });
  });
  assert.deepEqual(await handler(event), { ok: true });
  await assert.rejects(handler({ arg: "x".repeat(5000000) }), /Invalid SQLite worker request/);
  for (const outside of ["example.org", "10.94.0.1", "10.94.0.127", "10.94.0.128", "10.94.1.4"]) {
    process.env.WORKER_IP = outside;
    await assert.rejects(handler(event), /Invalid private SQLite worker address/);
  }
  process.env.WORKER_IP = "10.94.0.4";
  await assert.rejects(handler({ op: "query" }), /SQLite worker unavailable/);
  setEnv(t, "WORKER_TLS", "{}");
  await assert.rejects(handler(event), /SQLite worker unavailable/);
  assert.equal(fetch.mock.callCount(), 1);
});

test("the bridge suppresses worker response parser diagnostics", async (t) => {
  setEnv(t, "WORKER_IP", "10.94.0.4");
  t.mock.method(globalThis, "fetch", async () => new Response("Private diagnostic detail"));
  await assert.rejects(handler({ op: "health" }), { message: "SQLite worker unavailable" });
});

test("backup validation rejects receipts outside the church prefix and ignores AWS endpoint overrides", async (t) => {
  setEnv(t, "STORE_S3_BUCKET", "unit-test");
  setEnv(t, "AWS_ENDPOINT_URL", "https://example.org");
  setEnv(t, "AWS_PROFILE", "test-profile");
  const temp = mkdtempSync(join(tmpdir(), "church-store-privacy-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const church = "LAB00000001";
  mkdirSync(join(temp, church));
  const file = join(temp, church, "backup.sqlite");
  const originalKey = "churches/" + church + "/backup.sqlite";
  writeFileSync(file, "synthetic test");
  writeFileSync(
    receiptPath(file),
    JSON.stringify({
      bucket: "unit-test",
      originalKey,
      key: "churches/LAB00000002/backup.sqlite",
      sha256: "1".repeat(64),
    }),
  );
  assert.equal(uploaded(file), false);
  const aws = t.mock.method(childProcess, "execFile", (command, args, options, done) => {
    assert.equal(command, "/usr/bin/aws");
    assert.equal(options.env.AWS_ENDPOINT_URL, undefined);
    assert.equal(options.env.AWS_PROFILE, undefined);
    assert.equal(options.env.AWS_CONFIG_FILE, "/dev/null");
    assert.equal(options.env.AWS_SHARED_CREDENTIALS_FILE, "/dev/null");
    assert.equal(options.env.AWS_EC2_METADATA_V1_DISABLED, "true");
    assert.ok(args.includes("--region=us-east-2"));
    done(Error("An error occurred (AccessDenied) with private diagnostic detail"));
  });
  await assert.rejects(upload(file, church), { message: "S3 snapshot upload failed (AccessDenied)" });
  assert.equal(aws.mock.callCount(), 1);
});

test("only a mutually authenticated TLS connection may query the private worker", async (t) => {
  const { once } = require("node:events");
  const { readFileSync } = require("node:fs");
  const { post } = require("./bridge.cjs");
  const dir = mkdtempSync(join(tmpdir(), "demo-tls-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  setEnv(t, "STORE_DIR", dir);
  const { serverForWorker } = require("./store.cjs");
  for (const name of ["client", "server", "other"]) {
    const server = name === "server";
    childProcess.execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:prime256v1",
        "-nodes",
        "-days",
        "1",
        "-subj",
        "/CN=" + (server ? "worker" : name) + ".demo.internal",
        "-addext",
        "extendedKeyUsage=" + (server ? "serverAuth" : "clientAuth"),
        ...(server ? ["-addext", "subjectAltName=DNS:worker.demo.internal"] : []),
        "-keyout",
        name + ".key",
        "-out",
        name + ".pem",
      ],
      { cwd: dir, stdio: "ignore" },
    );
  }
  const pem = (file) => readFileSync(join(dir, file), "utf8");
  const server = serverForWorker(dir).listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  const opts = { server: pem("server.pem"), client: pem("client.pem"), key: pem("client.key") };
  const send = (credentials) => post("127.0.0.1", '{"op":"health"}', credentials, server.address().port);
  assert.equal(JSON.parse(await send(opts)).ok, true);
  await assert.rejects(send({ server: opts.server }));
  await assert.rejects(send({ ...opts, client: pem("other.pem"), key: pem("other.key") }));
  await assert.rejects(send({ ...opts, server: pem("other.pem") }));
});
