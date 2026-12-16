import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";
import { begin, prepare, restore, temporarySource } from "./relay-close.mjs";
import { runtimeRole } from "./signing.mjs";
import { relayStack } from "./rotation.mjs";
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
  const state = { updates: 0, probes: 0, worker: "10.95.0.10" };
  const vpc = { SecurityGroupIds: ["sg"], SubnetIds: ["subnet"] };
  // Use the same stack generator and NoEcho references as signing-stage.
  const legacy = { JWT_SECRET: "old" };
  const { template } = relayStack(legacy, env, name => ({
    State: "Active", Runtime: "nodejs24.x", Handler: "index.handler", MemorySize: 512, VpcConfig: vpc,
    Environment: { Variables: { WORKER_IP: state.worker, TLS: "fixture", WORKER_TLS: "directory",
      AUTH: storageAuth(name.replace("api-Prod-", "").split(":")[0], legacy) } }
  }));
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
      case "cloudformation/get-template": {
        const body = structuredClone(template);
        if (state.source) body.Resources.churchstore.Properties.Code.ZipFile = state.source;
        return { TemplateBody: state.asText ? JSON.stringify(body) : body };
      }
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
  state.asText = true;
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

test("recovery dispatch validates the canary before enable and stops on a failed probe", () => {
  const workflow = readFileSync(new URL("../../.github/workflows/sqlite-operations.yml", import.meta.url), "utf8");
  const start = workflow.indexOf('case "$OPERATION" in', workflow.indexOf("index-canary|index-enable|"));
  const commands = workflow.slice(start, workflow.indexOf(" ;;\n            role)", start));
  assert.ok(start > 0 && commands.includes('ACTION=upgrade INDEX_PHASE="$phase"'));
  const run = (operation, reject = false) => spawnSync("bash", ["-se"], {
    env: { OPERATION: operation, REJECT: String(reject) }, encoding: "utf8",
    input: [
      'node(){ echo "$OPERATION:$INDEX_PHASE"; [[ $REJECT == false ]]; }',
      'bash(){ echo "$OPERATION:$INDEX_PHASE:$ACTION"; }',
      commands
    ].join("\n")
  });
  for (const op of ["index-enable", "index-enable-recover"]) {
    const ok = run(op);
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(ok.stdout, "index-test:canary\n" + op + ":all:upgrade\nindex-test:all\n");
    const fail = run(op, true);
    assert.notEqual(fail.status, 0);
    assert.equal(fail.stdout, "index-test:canary\n");
  }
});

test("only the exact timeout runs the temporary relay, for matching phase pairs only", t => {
  const source = readFileSync(new URL("../church-store/prod/inactive/upgrade.sh", import.meta.url), "utf8");
  const start = source.indexOf('if [[ ${OPERATION:-} == index-recover');
  const commands = source.slice(start, source.indexOf("\nfi\n", start) + 4);
  assert.ok(start > 0 && commands.includes("remote retry"));
  const dir = work(t);
  const run = (operation, phase, code, marker = "No quiet interval for worker restart") => spawnSync("bash", ["-seu"], {
    env: { OPERATION: operation, INDEX_PHASE: phase, STAGE: "Prod", code: String(code), marker, dir }, encoding: "utf8",
    input: [
      'remote(){ echo "$1"; if [[ $1 == first ]]; then echo "$marker" > "$dir/installed"; return "$code"; fi; }',
      'node(){ echo "$2"; }', commands
    ].join("\n")
  });
  for (const [op, phase] of [["index-recover", "canary"], ["index-enable-recover", "all"]]) {
    assert.equal(run(op, phase, 0).stdout, "first\n");
    assert.equal(run(op, phase, 75).stdout, "first\nbegin\nretry\nrestore\n");
    assert.equal(run(op, phase, 75, "Unexpected error").stdout, "first\n");
    assert.equal(run(op, phase, 255).stdout, "first\n");
    assert.notEqual(run(op, phase === "all" ? "canary" : "all", 75).status, 0);
    assert.notEqual(run(op, "pause", 75).status, 0);
  }
  assert.equal(run("index-enable", "all", 75).stdout, "upgrade\n");
});
