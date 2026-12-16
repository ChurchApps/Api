import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { chmodSync, readFileSync, writeFileSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { createRequire } from "node:module";
import { signingSlot, storageAuth, storageEnvelope, storageRelay } from "../../src/shared/infrastructure/demo/storageSigning.ts";
import { configureSigning, guardRelease, kinds, liveSigning, privateFiles, probeSigning, runtimeRole } from "./signing.mjs";
import { drain, inspectAliases, legacyDeny, relayStack, verifyDecisions } from "./rotation.mjs";

const legacy = { JWT_SECRET: "fixture-only", SQLITE_SIGNING_SLOT: "legacy" };
const signed = { ...legacy, SQLITE_SIGNING_SLOT: "a", SQLITE_SIGNING_KEY: "c".repeat(64) };
const source = () => JSON.parse(readFileSync(new URL("../template.json", import.meta.url)));
const configs = env => Array.from({ length: 9 }, () => ({
  State: "Active", LastUpdateStatus: "Successful", Role: runtimeRole,
  Environment: { Variables: { STAGE: "Prod", ENVIRONMENT: "Prod", PROD_DIRECTORY_SQLITE: "1", ...env } }
}));
const stack = paths => ({
  StackStatus: "UPDATE_COMPLETE", Outputs: [{ OutputKey: "Role", OutputValue: runtimeRole }],
  Parameters: [{ ParameterKey: "SigningPaths", ParameterValue: paths }]
});
const template = (env, target) => {
  const t = source();
  configureSigning(t, env, target);
  for (const r of Object.values(t.Resources)) if (r.Type === "AWS::Lambda::Function") r.Properties.Role = runtimeRole;
  return t;
};

test("all signed routes use independent labels, preserve old versions and reject incomplete configuration", () => {
  const keys = kinds.map(k => storageAuth(k, signed));
  assert.equal(new Set(keys).size, 4);
  for (const [i, k] of kinds.entries()) {
    assert.ok(storageAuth(k, legacy) !== keys[i]);
    assert.ok(storageAuth(k, { ...signed, JWT_SECRET: "rotated" }) === keys[i]);
    assert.equal(storageRelay(k, ":1", legacy), "api-Prod-" + k + ":1");
    assert.equal(storageRelay(k, ":1", signed), "api-Prod-signed-a-" + k);
  }
  for (const env of [{ SQLITE_SIGNING_KEY: signed.SQLITE_SIGNING_KEY }, { ...signed, SQLITE_SIGNING_SLOT: "legacy" },
    { ...signed, SQLITE_SIGNING_SLOT: "unknown" }, { ...signed, SQLITE_SIGNING_KEY: undefined },
    { ...signed, SQLITE_SIGNING_KEY: "invalid" }, { ...signed, JWT_SECRET: signed.SQLITE_SIGNING_KEY }]) {
    assert.throws(() => signingSlot(env));
    assert.throws(() => storageEnvelope("directory", { op: "health" }, env));
  }
});

test("the candidate relays preserve dedicated boundaries and every supported church ID length", () => {
  const require = createRequire(import.meta.url);
  for (const [kind, folder, ids] of [
    ["church-store", "registrations", ["1", "12", "321", "Old12345", "ChurchId001"]],
    ["church-pilot", "pilot", ["2ZSd14aDYE4"]],
    ["ironwood-store", "ironwood", ["Hchi650pfrH"]]
  ]) {
    const { authorize } = require("../church-store/prod/" + folder + "/relay.cjs");
    const env = { AUTH: storageAuth(kind, signed) };
    for (const church of ids) {
      const input = { op: "query", church };
      assert.deepEqual(authorize(storageEnvelope(kind, input, signed), env, Date.now()), input);
      assert.throws(() => authorize(storageEnvelope(kind, input, legacy), env, Date.now()));
      assert.throws(() => authorize(storageEnvelope("directory", input, signed), env, Date.now()));
      assert.throws(() => authorize(storageEnvelope(kind, { ...input, op: "ironBackup" }, signed), env, Date.now()));
    }
  }
});

test("promotion requires a verified baseline and dual grants, rollback cannot downgrade, active key drift fails closed", () => {
  const first = template(legacy, "a");
  const params = { SsmSqliteSigning: signed.SQLITE_SIGNING_KEY, SsmJwtSecret: legacy.JWT_SECRET };
  assert.ok(!JSON.stringify(first).includes(params.SsmSqliteSigning));
  assert.ok(first.Parameters.SsmSqliteSigning.NoEcho);
  const pre = configs(legacy);
  guardRelease(pre, first, params, "a", stack("legacy-a"));
  assert.throws(() => guardRelease(configs({ JWT_SECRET: "first" }), first, params, "a", stack("legacy-a")));
  assert.throws(() => guardRelease(pre, first, params, "a", stack("legacy")));
  const post = configs(signed);
  guardRelease(post, template(signed), params, "", stack("a"));
  assert.throws(() => guardRelease(post, template(legacy), params, "", stack("legacy-a")));
  assert.throws(() => guardRelease(post, first, { SsmSqliteSigning: "b".repeat(64) }, "", stack("a")));
  assert.throws(() => guardRelease(post, template(signed, "b"), params, "b", stack("a-b")));
  guardRelease(post, template(signed, "b"), { SsmSqliteSigning: "b".repeat(64) }, "b", stack("a-b"));
  post[4].Environment.Variables.SQLITE_SIGNING_KEY = "a".repeat(64);
  assert.throws(() => liveSigning(post));
  const old = template(legacy);
  guardRelease(pre, old, params);
  assert.throws(() => guardRelease(pre, old, { SsmJwtSecret: "changed" }));
  old.Resources.WebLambdaFunction.Properties.Role = "other";
  assert.throws(() => guardRelease(pre, old, params));
});

test("generated stack only contains scoped private relays and NoEcho credentials, rejects a moved worker", () => {
  const config = name => ({
    State: "Active", Runtime: "nodejs24.x", Handler: "index.handler", MemorySize: 512,
    VpcConfig: { SecurityGroupIds: ["sg-private"], SubnetIds: ["subnet-private"] },
    Environment: { Variables: {
      WORKER_IP: "10.95.0.145", TLS: "secret-tls", WORKER_TLS: "secret-tls", MANAGE: "secret-admin",
      AUTH: storageAuth(name.replace("api-Prod-", "").split(":")[0], legacy)
    } }
  });
  const { template: t, values } = relayStack(legacy, signed, config);
  assert.equal(Object.keys(t.Parameters).length, 8);
  assert.ok(Object.values(t.Parameters).every(p => p.NoEcho));
  assert.ok(!JSON.stringify(t).includes("secret-tls") && !JSON.stringify(t).includes(signed.SQLITE_SIGNING_KEY));
  assert.ok(!JSON.stringify(values).includes("secret-admin"));
  const functions = Object.values(t.Resources).filter(r => r.Type === "AWS::Lambda::Function");
  assert.equal(functions.length, 4);
  assert.ok(functions.every(f => f.Properties.FunctionName.startsWith("api-Prod-signed-a-") && !f.Properties.Environment.Variables.MANAGE));
  assert.ok(!Object.values(t.Resources).some(r => r.Type === "AWS::Lambda::Permission"));
  assert.throws(() => relayStack(legacy, signed, name => {
    const r = config(name);
    if (name.endsWith(":2")) r.Environment.Variables.TLS = "different-worker";
    return r;
  }));
});

test("candidate probes send signed read-only health checks and require rejection of legacy signatures", () => {
  let count = 0;
  let acceptLegacy = false;
  const aws = (...args) => {
    const kind = args[3].replace("api-Prod-signed-a-", "");
    const auth = storageAuth(kind, signed);
    if (args[1] === "get-function-configuration")
      return { State: "Active", LastUpdateStatus: "Successful", Environment: { Variables: { AUTH: auth } } };
    const path = args[5].slice("fileb://".length);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    const { body, mac } = JSON.parse(readFileSync(path));
    assert.equal(JSON.parse(body).input.op, "health");
    const valid = mac === createHmac("sha256", auth).update(body).digest("hex");
    const reject = !valid && !acceptLegacy;
    count++;
    writeFileSync(args[6], JSON.stringify(reject
      ? { ok: false, code: kind === "directory" ? "DIRECTORY_REJECTED" : kind === "church-store" ? "STORE_REJECTED" : "PILOT_REJECTED" }
      : { ok: true, live: true, latest: 1, weekly: 1, engine: "sqlite", mtls: true, offsite: true, schemaVersion: 1 }));
    return { StatusCode: 200 };
  };
  probeSigning(signed, aws);
  assert.equal(count, 8);
  acceptLegacy = true;
  assert.throws(() => probeSigning(signed, aws));
});

test("retirement blocks a warm deployment, an alias or recent calls and grants nothing to the legacy role", () => {
  const old = [{ LastModified: new Date(0).toISOString() }];
  const quiet = () => ({ Aliases: [], Datapoints: [] });
  drain(old, ["retired"], quiet);
  assert.throws(() => drain([{ LastModified: new Date().toISOString() }], ["retired"], quiet));
  assert.throws(() => drain(old, ["retired"], () => ({ Aliases: [{}] })));
  assert.throws(() => drain(old, ["retired"], () => ({ Aliases: [], Datapoints: [{ Sum: 1 }] })));
  const deny = legacyDeny().Statement[0];
  assert.ok(deny.Effect === "Deny" && deny.Action === "lambda:InvokeFunction" && deny.Resource.length === 8);
  assert.ok(deny.Resource.every(r => !r.includes("-signed-")));
});

test("AWS errors are redacted, including malformed JSON output", () => {
  privateFiles(file => {
    const script = file("aws", "#!/bin/sh\necho PRIVATE_STDOUT\necho PRIVATE_STDERR >&2\nexit ${STATUS}\n");
    chmodSync(script, 0o700);
    for (const STATUS of ["0", "1"]) {
      const result = spawnSync(process.execPath, ["--input-type=module", "-e",
        "import {signingAws} from './deploy/sqlite/signing.mjs'; signingAws('ssm','get-parameter')"],
      { encoding: "utf8", env: { PATH: script.slice(0, -4), STATUS } });
      assert.equal(result.status, 1);
      assert.match(result.stderr, /SQLite signing AWS ssm get-parameter failed/);
      assert.ok(!/PRIVATE/.test(result.stderr + result.stdout));
    }
  });
});

test("relay authorization verifies individual IAM results even when the aggregate denies access", () => {
  const arns = ["fixture-a", "fixture-b"];
  const denied = ["explicitDeny"];
  const rows = arns.map(EvalResourceName => ({ EvalResourceName, EvalResourceDecision: "explicitDeny" }));
  const action = { EvalActionName: "lambda:InvokeFunction", EvalDecision: "explicitDeny" };
  const grouped = ResourceSpecificResults => [{ ...action, ResourceSpecificResults }];
  verifyDecisions(arns, grouped(rows), denied);
  verifyDecisions(arns, arns.map(EvalResourceName => ({ ...action, EvalResourceName })), denied);
  assert.throws(() => verifyDecisions(arns, grouped(rows.slice(1)), denied), /Missing/);
  assert.throws(() => verifyDecisions(arns, grouped([rows[0], rows[0]]), denied), /Missing/);
  assert.throws(() => verifyDecisions(arns, grouped([{ ...rows[0], EvalResourceName: "unknown" }]), denied), /Unrecognized/);
  rows[1].EvalResourceDecision = "allowed";
  assert.throws(() => verifyDecisions(arns, grouped(rows), denied), /Unexpected/);
  rows[0].EvalResourceDecision = "allowed";
  verifyDecisions(arns, grouped(rows), ["allowed"]);
});

test("alias checks allow only unweighted latest on a signed application and reject incomplete inventory", () => {
  const FunctionName = "api-Prod-web";
  const FunctionArn = "arn:aws:lambda:us-east-2:428019619026:function:" + FunctionName;
  const c = { ...configs(signed)[0], FunctionName, FunctionArn, Version: "$LATEST", CodeSha256: "abc" };
  const entry = { Name: "current", AliasArn: FunctionArn + ":current", FunctionVersion: "$LATEST", RevisionId: "test" };
  const list = (alias, extra = {}) => (_, action) => action === "list-aliases" ? { Aliases: [alias], ...extra } : c;
  inspectAliases(c, list(entry));
  assert.throws(() => inspectAliases(c, list(entry, { NextMarker: "next" })));
  assert.throws(() => inspectAliases(c, list({ ...entry, FunctionVersion: "3" })));
  assert.throws(() => inspectAliases(c, list({ ...entry, RoutingConfig: { AdditionalVersionWeights: { "2": 0.3 } } })));
  assert.throws(() => inspectAliases(c, list({ ...entry, AliasArn: "unknown" })));
  assert.throws(() => inspectAliases({ ...c, Environment: configs(legacy)[0].Environment }, list(entry)));
});
