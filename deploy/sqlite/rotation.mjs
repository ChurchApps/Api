// Only the manually dispatched SQLite maintenance workflow may provision relays.
// Stage an unreferenced slot. No live Lambda, worker or database is modified.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { setTimeout as wait } from "node:timers/promises";
import { signingSlot, storageAuth, storageRelay } from "../../src/shared/infrastructure/demo/storageSigning.ts";
import { signingAws as aws, allowedSlots, kinds, liveSigning, privateFiles, probeSigning,
  requireSafe, runtimeRole, runtimeStack, signingPath } from "./signing.mjs";

const text = path => readFileSync(new URL(path, import.meta.url), "utf8");
const fnArn = name => "arn:aws:lambda:us-east-2:428019619026:function:" + name;
const fn = name => aws("lambda", "get-function-configuration", "--function-name", name);
const stack = name => aws("cloudformation", "describe-stacks", "--stack-name", name).Stacks[0];
const aliases = { directory: "", "church-store": ":lifecycle", "church-pilot": ":1", "ironwood-store": ":1" };
const source = kind => {
  if (kind === "directory") {
    const bridge = text("../church-store/bridge.cjs").split("exports.handler =")[0].replace("worker.demo.internal", "worker.prod.internal");
    return bridge + text("../prod-directory/relay.cjs");
  }
  const dir = { "church-store": "registrations", "church-pilot": "pilot", "ironwood-store": "ironwood" }[kind];
  return text("../church-store/prod/" + dir + "/relay.cjs");
};

export function relayStack(current, candidate, read = fn) {
  const Parameters = {}, values = {};
  const Resources = {
    RelayRole: {
      Type: "AWS::IAM::Role",
      Properties: {
        AssumeRolePolicyDocument: { Version: "2012-10-17", Statement: [
          { Effect: "Allow", Principal: { Service: "lambda.amazonaws.com" }, Action: "sts:AssumeRole" }
        ] },
        ManagedPolicyArns: ["arn:aws:iam::aws:policy/service-role/AWSLambdaVPCAccessExecutionRole"],
        // Only the Lambda service needs ENI permissions. The JS relay needs no AWS APIs.
        Policies: [{ PolicyName: "NoEc2FromCode", PolicyDocument: { Version: "2012-10-17", Statement: [{
          Effect: "Deny", Action: "ec2:*", Resource: "*", Condition: { Null: { "lambda:SourceFunctionArn": "false" } }
        }] } }]
      }
    }
  };
  for (const kind of kinds) {
    const cfg = read(storageRelay(kind, aliases[kind], current));
    const vars = cfg.Environment.Variables;
    const { SecurityGroupIds, SubnetIds } = cfg.VpcConfig;
    const tls = kind === "directory" ? "WORKER_TLS" : "TLS";
    requireSafe(cfg.State === "Active" && cfg.Handler === "index.handler" && cfg.Runtime === "nodejs24.x"
      && vars.AUTH === storageAuth(kind, current) && /^10\.95\.0\.\d{1,3}$/.test(vars.WORKER_IP)
      && vars[tls] && SecurityGroupIds.length === 1 && SubnetIds.length === 1, "Unexpected source relay for " + kind);
    if (kind === "church-store" && signingSlot(current) === "legacy") {
      for (const version of [1, 2, 3, 4]) {
        const pinned = read("api-Prod-church-store:" + version).Environment.Variables;
        requireSafe(pinned.WORKER_IP === vars.WORKER_IP && pinned.TLS === vars.TLS && pinned.AUTH === vars.AUTH,
          "Pinned church versions do not point to the same worker");
      }
    }
    const id = kind.replaceAll("-", "");
    const name = storageRelay(kind, "", candidate);
    const secret = (label, value) => {
      const key = id + label;
      Parameters[key] = { Type: "String", NoEcho: true };
      values[key] = value;
      return { Ref: key };
    };
    Resources[id] = {
      Type: "AWS::Lambda::Function",
      Properties: {
        FunctionName: name, Runtime: "nodejs24.x", Handler: "index.handler", Timeout: 15, MemorySize: cfg.MemorySize,
        Role: { "Fn::GetAtt": ["RelayRole", "Arn"] }, VpcConfig: { SubnetIds, SecurityGroupIds },
        Environment: { Variables: { WORKER_IP: vars.WORKER_IP, [tls]: secret("Tls", vars[tls]), AUTH: secret("Auth", storageAuth(kind, candidate)) } },
        Code: { ZipFile: source(kind) }
      }
    };
    Resources[id + "Logs"] = { Type: "AWS::Logs::LogGroup", Properties: {
      LogGroupName: "/aws/lambda/" + name, RetentionInDays: 7
    } };
  }
  return { template: { Parameters, Resources }, values };
}

function inventory() {
  const names = Object.values(JSON.parse(text("../template.json")).Resources)
    .filter(r => r.Type === "AWS::Lambda::Function").map(r => r.Properties.FunctionName["Fn::Sub"].replace("${Stage}", "Prod"));
  const configs = names.map(fn);
  const env = liveSigning(configs);
  const active = signingSlot(env);
  const paths = allowedSlots(stack(runtimeStack));
  requireSafe(configs.every(c => c.Role === runtimeRole) && paths.includes(active) && env.SQLITE_SIGNING_SLOT === active
    && ["CREATE_COMPLETE", "UPDATE_COMPLETE", "UPDATE_ROLLBACK_COMPLETE"].includes(stack("api-Prod").StackStatus),
  "Deploy a compatible release on the dedicated runtime role first");
  return { configs, env, active, paths };
}

function applyPaths(paths) {
  aws("cloudformation", "deploy", "--stack-name", runtimeStack, "--template-file", "deploy/sqlite/runtime.yml",
    "--parameter-overrides", "Stage=Prod", "SigningPaths=" + paths, "--capabilities", "CAPABILITY_NAMED_IAM",
    "--no-fail-on-empty-changeset");
  requireSafe(allowedSlots(stack(runtimeStack)).join("-") === paths, "Runtime policy update failed");
}

function verifyAccess(slot, allow, role = runtimeRole) {
  const names = kinds.map(kind => slot === "legacy" ? "api-Prod-" + kind + aliases[kind] : "api-Prod-signed-" + slot + "-" + kind);
  if (slot === "legacy") names.push(...[1, 2, 3, 4].map(v => "api-Prod-church-store:" + v));
  const decisions = aws("iam", "simulate-principal-policy", "--policy-source-arn", role,
    "--action-names", "lambda:InvokeFunction", "--resource-arns", ...names.map(fnArn)).EvaluationResults;
  const expected = role !== runtimeRole ? ["explicitDeny"] : allow ? ["allowed"] : ["implicitDeny", "explicitDeny"];
  verifyDecisions(names.map(fnArn), decisions, expected);
}

// IAM groups evaluations by action. An aggregate denial may hide an allowed
// resource, so verify the decision and ARN of every requested relay separately.
export function verifyDecisions(arns, decisions, expected) {
  const seen = new Set();
  for (const result of decisions) {
    requireSafe(result.EvalActionName?.toLowerCase() === "lambda:invokefunction", "Unexpected IAM action");
    const rows = result.ResourceSpecificResults?.length ? result.ResourceSpecificResults :
      [{ EvalResourceName: result.EvalResourceName, EvalResourceDecision: result.EvalDecision }];
    for (const { EvalResourceName: name, EvalResourceDecision: decision } of rows) {
      requireSafe(arns.includes(name), "Unrecognized IAM relay resource");
      requireSafe(expected.includes(decision), "Unexpected invoke decision for " + name.split(":function:").pop());
      seen.add(name);
    }
  }
  requireSafe(arns.every(name => seen.has(name)), "Missing IAM relay decision");
}

function check(slot, env) {
  if (slot !== "legacy") {
    const param = aws("ssm", "get-parameter", "--name", signingPath(slot), "--with-decryption").Parameter;
    requireSafe(param.Type === "SecureString" && (signingSlot(env) !== slot || param.Value === env.SQLITE_SIGNING_KEY),
      "Live signing key differs from SSM");
    probeSigning({ ...env, SQLITE_SIGNING_SLOT: slot, SQLITE_SIGNING_KEY: param.Value });
  }
  verifyAccess(slot, true);
}

function stage({ paths, active, env }) {
  requireSafe(paths.length === 1, "A second route is already enabled. Verify, promote or retire it first");
  const slot = active === "a" ? "b" : "a";
  const candidate = { ...env, SQLITE_SIGNING_SLOT: slot, SQLITE_SIGNING_KEY: randomBytes(32).toString("hex") };
  const { template, values } = relayStack(env, candidate);
  const stackName = "api-Prod-signed-" + slot;
  privateFiles(file => {
    const params = Object.entries(values).map(([ParameterKey, ParameterValue]) => ({ ParameterKey, ParameterValue }));
    // Use file arguments, never an inline shell value. The template has NoEcho refs only.
    aws("ssm", "put-parameter", "--name", signingPath(slot), "--type", "SecureString", "--overwrite",
      "--value", "file://" + file("key", candidate.SQLITE_SIGNING_KEY));
    aws("cloudformation", "deploy", "--stack-name", stackName, "--template-file", file("template", JSON.stringify(template)),
      "--parameter-overrides", "file://" + file("params", JSON.stringify(params)), "--capabilities", "CAPABILITY_IAM",
      "--no-fail-on-empty-changeset");
  });
  probeSigning(candidate);
  requireSafe(inventory().active === active, "Active signing configuration changed");
  applyPaths(active === "legacy" ? "legacy-a" : "a-b");
  console.log("Staged slot " + slot + ". Production traffic remains on " + active);
}

// An unweighted alias of $LATEST follows the signed configuration we just
// checked. Pinned or weighted targets have a separate lifecycle and require
// review, even when they have received no traffic in the last hour.
export function inspectAliases(config, call = aws) {
  const name = config.FunctionName;
  const result = call("lambda", "list-aliases", "--function-name", name);
  requireSafe(Array.isArray(result.Aliases) && !result.NextMarker, "Incomplete application alias list");
  for (const alias of result.Aliases) {
    const version = alias.FunctionVersion;
    const weighted = Object.keys(alias.RoutingConfig?.AdditionalVersionWeights ?? {}).length > 0;
    const pinned = /^[1-9][0-9]*$/.test(version);
    const latest = version === "$LATEST";
    requireSafe((latest || pinned) && config.Version === "$LATEST" && config.Role === runtimeRole
      && config.FunctionArn === fnArn(name) && alias.AliasArn === config.FunctionArn + ":" + alias.Name
      && /^[A-Za-z0-9_-]+$/.test(alias.Name) && alias.RevisionId, "Unexpected application alias");
    const target = latest ? config : call("lambda", "get-function-configuration", "--function-name", name, "--qualifier", version);
    const env = target.Environment?.Variables;
    const current = config.Environment.Variables;
    const sameSigning = !!current.SQLITE_SIGNING_KEY && current.SQLITE_SIGNING_SLOT === env?.SQLITE_SIGNING_SLOT
      && current.SQLITE_SIGNING_KEY === env?.SQLITE_SIGNING_KEY && target.Role === runtimeRole;
    console.log("Application alias review", name, "version", version, "weighted", weighted,
      "sameCode", target.CodeSha256 === config.CodeSha256, "sameSigning", sameSigning,
      "runtimeRole", target.Role === runtimeRole);
    requireSafe(latest && !weighted && sameSigning, "Review pinned, weighted or incompatible application alias before retiring access");
  }
}

export function drain(configs, names, call = aws, now = Date.now(), minutes = 10) {
  for (const c of configs) {
    requireSafe(Date.parse(c.LastModified) <= now - 20 * 60_000, "Wait 20 minutes after the API deployment");
    inspectAliases(c, call);
  }
  const end = new Date(now - 3 * 60_000).toISOString();
  const start = new Date(now - (minutes + 3) * 60_000).toISOString();
  for (const name of names) {
    const result = call("cloudwatch", "get-metric-statistics", "--namespace", "AWS/Lambda", "--metric-name", "Invocations",
      "--dimensions", "Name=FunctionName,Value=" + name, "--start-time", start, "--end-time", end,
      "--period", "60", "--statistics", "Sum");
    requireSafe(result.Datapoints.every(p => p.Sum === 0), "Still seeing traffic on " + name);
  }
}

export function legacyDeny() {
  return { Version: "2012-10-17", Statement: [{
    Effect: "Deny", Action: "lambda:InvokeFunction",
    Resource: kinds.flatMap(k => [fnArn("api-Prod-" + k), fnArn("api-Prod-" + k + ":*")])
  }] };
}

function restrictLegacy({ configs, active, paths }) {
  requireSafe(active !== "legacy" && paths.length === 1, "Retire all earlier API routes first");
  verifyAccess("legacy", false);
  drain(configs, kinds.map(k => "api-Prod-" + k), aws, Date.now(), 60);
  const role = "ChurchAppsRole";
  const policy = "DenyRetiredProductionSqliteRelays";
  const names = aws("iam", "list-role-policies", "--role-name", role).PolicyNames;
  if (!names.includes(policy)) {
    requireSafe(inventory().active === active, "Active route changed");
    aws("iam", "put-role-policy", "--role-name", role, "--policy-name", policy,
      "--policy-document", JSON.stringify(legacyDeny()));
  }
}

async function run() {
  const { GITHUB_ACTIONS, GITHUB_REPOSITORY, GITHUB_REF, AWS_REGION, STAGE, OPERATION } = process.env;
  requireSafe(GITHUB_ACTIONS === "true" && GITHUB_REPOSITORY === "ChurchApps/Api" && GITHUB_REF === "refs/heads/main"
    && AWS_REGION === "us-east-2" && STAGE === "Prod" && aws("sts", "get-caller-identity").Account === "428019619026",
  "Use the production SQLite maintenance workflow");
  const state = inventory();
  const { active, paths, env, configs } = state;
  console.log("Production storage signing active=" + active + " permitted=" + paths.join(","));
  check(active, env);
  if (OPERATION === "signing-check") {
    for (const slot of paths) if (slot !== active) check(slot, env);
    if (active !== "legacy") for (const cfg of configs) inspectAliases(cfg);
    return;
  }
  if (OPERATION === "signing-restrict") {
    restrictLegacy(state);
    await wait(5000);
    verifyAccess("legacy", false, "arn:aws:iam::428019619026:role/ChurchAppsRole");
    console.log("Verified deny on legacy storage relay invocation");
    return;
  }
  if (OPERATION === "signing-stage") stage(state);
  else if (OPERATION === "signing-retire") {
    requireSafe(active !== "legacy" && paths.length === 2, "Expected two routes and an active signed release");
    const previous = paths.find(s => s !== active);
    drain(configs, kinds.map(k => "api-Prod-" + (previous === "legacy" ? "" : "signed-" + previous + "-") + k));
    requireSafe(inventory().active === active, "Live signing configuration changed");
    applyPaths(active);
    await wait(5000);
    verifyAccess(previous, false);
    console.log("Retired runtime access to " + previous);
  } else throw Error("Unknown signing operation");
  await wait(5000);
  const updated = inventory();
  for (const slot of updated.paths) check(slot, updated.env);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await run();
