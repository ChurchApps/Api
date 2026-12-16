// Last resort for a busy registration worker. No configuration, aliases, credentials,
// permissions, routes or worker requests are changed. Do not log AWS payloads.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { signingSlot, storageRelay, storageAuth, storageEnvelope } from "../../src/shared/infrastructure/demo/storageSigning.ts";
import { runtimeRole, liveSigning, requireSafe as check, signingAws } from "./signing.mjs";

// Diagnostics are fixed labels only. Never log exception text, arguments or AWS output.
let phase = "scope";
const original = readFileSync(new URL("../church-store/prod/registrations/relay.cjs", import.meta.url), "utf8");
const marker = 'headers: { "Content-Type": "application/json" },';
const digest = data => createHash("sha256").update(data).digest("base64");
const validName = name => /^api-Prod-signed-[ab]-church-store$/.test(name);
const ttl = 180000;
const arn = "arn:aws:lambda:us-east-2:428019619026:function:";

export function temporarySource(until) {
  check(Number.isSafeInteger(until) && original.split(marker).length === 2, "Unexpected relay source");
  return original.replace(marker, marker.slice(0, -3) + ', ...(Date.now() < ' + until + ' ? { Connection: "close" } : {}) },');
}

function unzip(zip, member) {
  return execFileSync("unzip", member ? ["-p", zip, member] : ["-Z1", zip], { stdio: "pipe", maxBuffer: 65536 });
}

export function prepare(dir, data, now) {
  phase = "source-package";
  const prior = join(dir, "prior.zip");
  writeFileSync(prior, data, { mode: 0o600 });
  // A runner killed without cleanup leaves an expired, self-disabling package.
  // Carry its original bytes forward only if both scripts match exactly.
  if (unzip(prior).toString() === "index.js\nprior.zip\n") {
    const old = unzip(prior, "index.js").toString();
    const expired = Number(/Date.now\(\) < (\d{13})/.exec(old)?.[1]);
    check(expired < now && old === temporarySource(expired), "Unexpected or active temporary relay");
    writeFileSync(prior, unzip(prior, "prior.zip"));
  }
  check(unzip(prior).toString() === "index.js\n" && unzip(prior, "index.js").toString() === original,
    "Active relay code differs from reviewed source");
  writeFileSync(join(dir, "index.js"), temporarySource(now + ttl), { mode: 0o600 });
  // The runner directory remains private. Both package members contain only
  // reviewed source, and Lambda needs to read them as an unprivileged UID.
  for (const path of [prior, join(dir, "index.js")]) chmodSync(path, 0o644);
  const zip = join(dir, "close.zip");
  check(!existsSync(zip), "Unexpected previous deployment");
  execFileSync("zip", ["-Xq", "close.zip", "index.js", "prior.zip"], { cwd: dir, stdio: "pipe" });
  return { prior: digest(readFileSync(prior)), close: digest(readFileSync(zip)) };
}

async function download(location) {
  const url = new URL(location);
  check(url.protocol === "https:" && url.hostname.endsWith(".amazonaws.com") && !url.port, "Unexpected Lambda storage");
  const result = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(10000) });
  check(result.ok && Number(result.headers.get("content-length")) > 0 &&
    Number(result.headers.get("content-length")) <= 65536, "Unexpected Lambda package");
  return Buffer.from(await result.arrayBuffer());
}

function identity(dir, call) {
  phase = "signing-inventory";
  const template = JSON.parse(readFileSync(new URL("../template.json", import.meta.url)));
  const apps = Object.values(template.Resources).filter(r => r.Type === "AWS::Lambda::Function")
    .map(r => r.Properties.FunctionName["Fn::Sub"].replace("${Stage}", "Prod"));
  const configs = apps.map(fn => call("lambda", "get-function-configuration", "--function-name", fn));
  const env = liveSigning(configs);
  const slot = signingSlot(env);
  const worker = JSON.parse(readFileSync(join(dir, "worker")));
  check(slot !== "legacy" && configs[0].Role === runtimeRole && /^i-[0-9a-f]+$/.test(worker.instance), "Unsigned route");
  const fn = storageRelay("church-store", "", env);
  const stack = "api-Prod-signed-" + slot;
  phase = "signed-stack";
  const state = call("cloudformation", "describe-stacks", "--stack-name", stack).Stacks[0];
  check(["CREATE_COMPLETE", "UPDATE_COMPLETE"].includes(state.StackStatus), "Signed stack is not stable");
  const result = call("cloudformation", "get-template", "--template-stage", "Original", "--stack-name", stack).TemplateBody;
  const props = (typeof result === "string" ? JSON.parse(result) : result).Resources.churchstore.Properties;
  check(props.FunctionName === fn && props.Runtime === "nodejs24.x" && props.Handler === "index.handler"
    && props.Code.ZipFile === original && props.Role["Fn::GetAtt"]?.join(".") === "RelayRole.Arn",
  "Unexpected CloudFormation relay");
  phase = "relay-identity";
  const info = call("lambda", "get-function", "--function-name", fn);
  const cfg = info.Configuration;
  const vars = cfg.Environment.Variables;
  const ip = call("ec2", "describe-instances", "--instance-ids", worker.instance, "--query",
    "Reservations[0].Instances[0].PrivateIpAddress");
  check(validName(fn) && cfg.FunctionName === fn && cfg.FunctionArn === arn + fn
    && cfg.State === "Active" && cfg.LastUpdateStatus === "Successful" && cfg.RevisionId && cfg.Version === "$LATEST"
    && cfg.Handler === "index.handler" && cfg.Runtime === "nodejs24.x" && !cfg.Layers?.length
    && cfg.Role.startsWith("arn:aws:iam::428019619026:role/" + stack + "-RelayRole-")
    && isDeepStrictEqual(props.VpcConfig.SubnetIds, cfg.VpcConfig.SubnetIds)
    && isDeepStrictEqual(props.VpcConfig.SecurityGroupIds, cfg.VpcConfig.SecurityGroupIds)
    && /^10\.95\.0\.\d+$/.test(ip) && vars.WORKER_IP === ip && vars.WORKER_IP === props.Environment.Variables.WORKER_IP
    && vars.AUTH === storageAuth("church-store", env) && vars.TLS && Object.keys(vars).length === 3,
  "Worker and signed relay configuration disagree");
  return { fn, env, cfg, location: info.Code.Location };
}

function probe(dir, call, fn, env) {
  const health = { op: "health", church: "REGCHECK001" };
  for (const refuse of [true, false]) {
    phase = refuse ? "legacy-rejection" : "signed-health";
    const request = storageEnvelope("church-store", health, refuse ? { JWT_SECRET: env.JWT_SECRET } : env);
    const input = join(dir, "request");
    writeFileSync(input, JSON.stringify(request), { mode: 0o600 });
    const output = join(dir, "result");
    const result = call("lambda", "invoke", "--function-name", fn, "--payload", "fileb://" + input, output);
    const data = JSON.parse(readFileSync(output));
    check(result.StatusCode === 200 && !result.FunctionError && (refuse ? data.ok === false && data.code === "STORE_REJECTED" :
      data.ok && data.engine === "sqlite" && data.mtls && data.canonicalCreate && data.rollingBackups && Number.isSafeInteger(data.schemaVersion) && data.schemaVersion >= 3),
    "Registration relay health or authentication probe failed");
  }
}

function update(dir, call, cfg, file, hash) {
  const fn = cfg.FunctionName;
  const data = join(dir, file);
  check(validName(fn) && cfg.FunctionArn === arn + fn && cfg.RevisionId && digest(readFileSync(data)) === hash, "Invalid update");
  phase = file === "prior.zip" ? "restore-code" : "switch-code";
  const changed = call("lambda", "update-function-code", "--function-name", fn, "--revision-id", cfg.RevisionId,
    "--zip-file", "fileb://" + data);
  check(changed.CodeSha256 === hash && changed.FunctionArn === cfg.FunctionArn, "Unexpected uploaded relay");
  call("lambda", "wait", "function-updated-v2", "--function-name", fn);
  const current = call("lambda", "get-function-configuration", "--function-name", fn);
  check(current.CodeSha256 === hash && current.State === "Active" && current.LastUpdateStatus === "Successful"
    && isDeepStrictEqual(current.Environment, cfg.Environment) && current.Role === cfg.Role
    && isDeepStrictEqual(current.VpcConfig, cfg.VpcConfig), "Unexpected relay state after update");
}

export async function begin(dir, call = signingAws, get = download) {
  const { fn, env, cfg, location } = identity(dir, call);
  phase = "relay-download";
  const bytes = await get(location);
  check(cfg.CodeSha256 === digest(bytes), "Lambda checksum mismatch");
  probe(dir, call, fn, env);
  const hashes = prepare(dir, bytes, Date.now());
  writeFileSync(join(dir, "restore.json"), JSON.stringify({ fn, ...hashes }), { mode: 0o600, flag: "wx" });
  update(dir, call, cfg, "close.zip", hashes.close);
  probe(dir, call, fn, env);
  console.log("Verified signed registration relay with short-lived Connection close");
}

export function restore(dir, call = signingAws) {
  phase = "restore-baseline";
  const receipt = join(dir, "restore.json");
  const { fn, prior, close } = JSON.parse(readFileSync(receipt));
  check(validName(fn), "Unexpected relay name");
  call("lambda", "wait", "function-updated-v2", "--function-name", fn);
  const cfg = call("lambda", "get-function-configuration", "--function-name", fn);
  check(cfg.FunctionName === fn && [close, prior].includes(cfg.CodeSha256), "Relay changed outside maintenance");
  if (cfg.CodeSha256 === close) update(dir, call, cfg, "prior.zip", prior);
  const state = identity(dir, call);
  check(state.fn === fn && state.cfg.CodeSha256 === prior, "Restoration mismatch");
  probe(dir, call, fn, state.env);
  unlinkSync(receipt);
  console.log("Verified exact signed registration relay restoration");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { GITHUB_ACTIONS, GITHUB_REF, GITHUB_REPOSITORY, STAGE, OPERATION, INDEX_PHASE } = process.env;
  const [, , action, dir] = process.argv;
  try {
    check(GITHUB_ACTIONS === "true" && GITHUB_REF === "refs/heads/main" && GITHUB_REPOSITORY === "ChurchApps/Api"
      && STAGE === "Prod" && ["begin", "restore"].includes(action)
      && ((OPERATION === "index-recover" && INDEX_PHASE === "canary") ||
        (OPERATION === "index-enable-recover" && INDEX_PHASE === "all"))
      && signingAws("sts", "get-caller-identity").Account === "428019619026", "Scope mismatch");
    if (action === "begin") await begin(dir);
    else restore(dir);
  } catch {
    // URLs, responses, signed payloads and configuration must not enter Actions logs.
    console.error("Bounded relay operation failed", action === "begin" ? "begin" : "restore", phase);
    process.exitCode = 1;
  }
}
