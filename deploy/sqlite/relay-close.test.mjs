import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";
import { begin, prepare, restore, temporarySource } from "./relay-close.mjs";
import { runtimeRole } from "./signing.mjs";
import { storageAuth, storageEnvelope } from "../../src/shared/infrastructure/demo/storageSigning.ts";

const source = readFileSync(new URL("../church-store/prod/registrations/relay.cjs", import.meta.url), "utf8");
const fn = "api-Prod-signed-a-church-store";
const env = { STAGE: "Prod", ENVIRONMENT: "Prod", PROD_DIRECTORY_SQLITE: "1", JWT_SECRET: "old",
  SQLITE_SIGNING_SLOT: "a", SQLITE_SIGNING_KEY: "3".repeat(64) };
const hash = bytes => createHash("sha256").update(bytes).digest("base64");
const work = t => {
  const dir = mkdtempSync(join(tmpdir(), "close-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

function fixture(t) {
  const dir = work(t);
  writeFileSync(join(dir, "worker"), JSON.stringify({ instance: "i-aaa" }));
  writeFileSync(join(dir, "index.js"), source);
  execFileSync("zip", ["-Xq", "live.zip", "index.js"], { cwd: dir });
  const bytes = readFileSync(join(dir, "live.zip"));
  const state = { updates: 0, probes: 0, worker: "10.95.0.10", source };
  const vpc = { SecurityGroupIds: ["sg"], SubnetIds: ["subnet"] };
  const cfg = { State: "Active", LastUpdateStatus: "Successful", RevisionId: "rev0", Version: "$LATEST",
    FunctionName: fn, FunctionArn: "arn:aws:lambda:us-east-2:428019619026:function:" + fn, Handler: "index.handler",
    Runtime: "nodejs24.x", VpcConfig: vpc, Role: "arn:aws:iam::428019619026:role/api-Prod-signed-a-RelayRole-example",
    Environment: { Variables: { TLS: "fixture", AUTH: storageAuth("church-store", env), WORKER_IP: state.worker } },
    CodeSha256: hash(bytes) };
  const app = { State: "Active", LastUpdateStatus: "Successful", Role: runtimeRole, Environment: { Variables: env } };
  const call = (service, action, ...args) => {
    switch (service + "/" + action) {
      case "ec2/describe-instances": return state.worker;
      case "cloudformation/describe-stacks": return { Stacks: [{ StackStatus: "CREATE_COMPLETE" }] };
      case "cloudformation/get-template": return { TemplateBody: { Resources: { churchstore: { Properties: {
        FunctionName: fn, VpcConfig: vpc, Code: { ZipFile: state.source }, Environment: cfg.Environment } } } } };
      case "lambda/get-function-configuration": return args[1] === fn ? structuredClone(cfg) : app;
      case "lambda/get-function": return { Configuration: structuredClone(cfg), Code: { Location: "memory" } };
      case "lambda/update-function-code": {
        assert.deepEqual(args.slice(0, 5), ["--function-name", fn, "--revision-id", cfg.RevisionId, "--zip-file"]);
        cfg.RevisionId = "rev" + ++state.updates;
        cfg.CodeSha256 = hash(readFileSync(args[5].slice(8)));
        return structuredClone(cfg);
      }
      case "lambda/wait": return {};
      case "lambda/invoke": {
        assert.equal(args[1], fn);
        const req = JSON.parse(readFileSync(args[3].slice(8)));
        const { input } = JSON.parse(req.body);
        assert.deepEqual(input, { op: "health", church: "REGCHECK001" });
        state.probes++;
        const ok = { ok: true, engine: "sqlite", mtls: true, canonicalCreate: true, rollingBackups: true, schemaVersion: 3 };
        writeFileSync(args[4], JSON.stringify(state.probes % 2 ? { ok: false, code: "STORE_REJECTED" } : ok));
        return { StatusCode: state.probes === state.failProbe ? 500 : 200 };
      }
      default: throw Error("Unexpected operation");
    }
  };
  return { dir, state, bytes, cfg, call, start: () => begin(dir, call, async () => bytes) };
}

test("only a signed and authenticated request uses close until the absolute expiry", async () => {
  const require = createRequire(import.meta.url), exports = {}, calls = [];
  const vars = { AUTH: storageAuth("church-store", env), TLS: JSON.stringify({ key: "k", client: "cert", server: "ca" }) };
  // Inject the test environment into a fresh context to avoid touching process.env.
  const run = async until => {
    const context = { Buffer, Date, AbortSignal, process: { env: vars }, exports,
      require: name => name === "node:https" ? { request(options) { calls.push(options); throw Error(); } } : require(name) };
    runInNewContext(temporarySource(until), context);
    const input = { op: "health", church: "REGCHECK001" };
    await exports.handler(storageEnvelope("church-store", input, { JWT_SECRET: "wrong" }));
    await exports.handler(storageEnvelope("church-store", input, env));
  };
  await run(Date.now() + 30000);
  await run(Date.now() - 1);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].headers.Connection, "close");
  assert.equal(calls[1].headers.Connection, undefined);
  for (const c of calls) {
    assert.equal(c.rejectUnauthorized, true);
    assert.equal(c.minVersion, "TLSv1.3");
    assert.equal(c.cert, "cert");
    assert.equal(c.ca, "ca");
  }
});

test("restores exact original bytes with revision guards and probes before, during, and after", async t => {
  const { dir, state, cfg, bytes, start, call } = fixture(t);
  await start();
  assert.notEqual(cfg.CodeSha256, hash(bytes));
  restore(dir, call);
  assert.equal(cfg.CodeSha256, hash(bytes));
  assert.equal(state.updates, 2);
  assert.equal(state.probes, 6);
});

test("a failed post-update probe is recoverable and unexpected drift cannot be overwritten", async t => {
  const { dir, state, cfg, bytes, start, call } = fixture(t);
  state.failProbe = 4;
  await assert.rejects(start, /probe failed/);
  const temp = cfg.CodeSha256;
  cfg.CodeSha256 = "external-change";
  assert.throws(() => restore(dir, call), /changed outside/);
  cfg.CodeSha256 = temp;
  restore(dir, call);
  assert.equal(cfg.CodeSha256, hash(bytes));
});

test("rejects unknown source, auth, IP or revision and failed health without an update", async t => {
  for (const mutate of [
    ({ state }) => state.source = "unexpected", ({ state }) => state.worker = "10.95.0.99",
    ({ cfg }) => cfg.Environment.Variables.AUTH = "bad", ({ cfg }) => cfg.CodeSha256 = "bad",
    ({ cfg }) => cfg.RevisionId = "", ({ state }) => state.failProbe = 2
  ]) {
    const f = fixture(t);
    mutate(f);
    await assert.rejects(f.start);
    assert.equal(f.state.updates, 0);
  }
});

test("runner loss leaves a self-expiring package with byte-exact restoration on retry", t => {
  const { dir, bytes } = fixture(t);
  const now = Date.now();
  prepare(dir, bytes, now);
  const listing = execFileSync("unzip", ["-Z", "-l", join(dir, "close.zip")], { encoding: "utf8" });
  assert.match(listing, /^-rw-r--r--.*index.js$/m);
  const temp = readFileSync(join(dir, "close.zip"));
  assert.throws(() => prepare(work(t), temp, now + 1000), /active temporary/);
  const next = work(t);
  prepare(next, temp, now + 181000);
  assert.deepEqual(readFileSync(join(next, "prior.zip")), bytes);
});
