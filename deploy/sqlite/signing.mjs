// Node 24 built-ins only. Used by the CLI, including dependency-free release rollbacks.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { signingSlot, storageAuth, storageEnvelope, storageRelay } from "../../src/shared/infrastructure/demo/storageSigning.ts";

export const runtimeRole = "arn:aws:iam::428019619026:role/api-Prod-sqlite-runtime";
export const runtimeStack = "api-Prod-runtime-access";
export const kinds = ["directory", "church-store", "church-pilot", "ironwood-store"];
const rejected = { directory: "DIRECTORY_REJECTED", "church-store": "STORE_REJECTED", "church-pilot": "PILOT_REJECTED", "ironwood-store": "PILOT_REJECTED" };
const churches = { "church-store": "REGCHECK001", "church-pilot": "2ZSd14aDYE4", "ironwood-store": "Hchi650pfrH" };
export const requireSafe = (test, message) => { if (!test) throw Error(message); };
export const signingPath = slot => "/prod/sqliteSigning/" + slot;
const functions = template => Object.values(template.Resources).filter(r => r.Type === "AWS::Lambda::Function").map(r => r.Properties);

export function signingAws(...args) {
  try {
    const output = execFileSync("aws", [...args, "--region", "us-east-2", "--output", "json", "--no-cli-pager"], {
      stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", env: { ...process.env, AWS_MAX_ATTEMPTS: "1" },
    });
    if (args[0] === "cloudformation" && args[1] === "deploy") return; // plain-text CLI progress
    return output.trim() ? JSON.parse(output) : {};
  } catch (e) {
    const failure = /An error occurred \(([a-zA-Z0-9]+)\)/.exec(String(e.stderr))?.[1];
    throw Error("SQLite signing AWS " + args.slice(0, 2).join(" ") + " failed" + (failure ? " " + failure : ""));
  }
}

export function privateFiles(work) {
  const dir = mkdtempSync(join(tmpdir(), "api-signing-"));
  const file = (name, data) => {
    const path = join(dir, name);
    if (data !== undefined) writeFileSync(path, data, { mode: 0o600 });
    return path;
  };
  try { return work(file); }
  finally { rmSync(dir, { force: true, recursive: true }); }
}

export function allowedSlots(stack) {
  requireSafe(["CREATE_COMPLETE", "UPDATE_COMPLETE"].includes(stack.StackStatus)
    && stack.Outputs?.some(o => o.OutputKey === "Role" && o.OutputValue === runtimeRole), "Runtime stack is not ready");
  const paths = stack.Parameters?.find(p => p.ParameterKey === "SigningPaths")?.ParameterValue ?? "legacy";
  requireSafe(["legacy", "legacy-a", "a", "a-b", "b"].includes(paths), "Unknown runtime signing paths");
  return paths.split("-");
}

export function configureSigning(source, env, promotion) {
  const current = signingSlot(env);
  const slot = promotion || current;
  requireSafe(!promotion || ["a", "b"].includes(promotion), "Unknown promotion target");
  if (slot !== "legacy") {
    source.Parameters.SsmSqliteSigning = { Type: "String", NoEcho: true, AllowedPattern: "[a-f0-9]{64}" };
    source.Metadata.SsmParameters.SsmSqliteSigning = { Path: signingPath(slot) };
  }
  for (const fn of functions(source)) {
    fn.Environment.Variables.SQLITE_SIGNING_SLOT = slot;
    if (slot !== "legacy") fn.Environment.Variables.SQLITE_SIGNING_KEY = { Ref: "SsmSqliteSigning" };
  }
}

export function liveSigning(configs) {
  const env = configs[0].Environment.Variables;
  const slot = signingSlot(env);
  requireSafe(configs.length === 9 && configs.every(cfg => {
    const v = cfg.Environment.Variables;
    return cfg.State === "Active" && cfg.LastUpdateStatus === "Successful" && v.STAGE === "Prod" && v.ENVIRONMENT === "Prod"
      && v.PROD_DIRECTORY_SQLITE === "1" && !Object.keys(v).some(k => k.endsWith("_CONNECTION_STRING"))
      && signingSlot(v) === slot && v.SQLITE_SIGNING_SLOT === env.SQLITE_SIGNING_SLOT && v.SQLITE_SIGNING_KEY === env.SQLITE_SIGNING_KEY
      && cfg.Role === configs[0].Role;
  }), "Production functions disagree on storage, role or signing configuration");
  return env;
}

export function guardRelease(configs, template, params, promotion, stack) {
  const env = liveSigning(configs);
  const current = signingSlot(env);
  const slot = promotion || current;
  const targets = functions(template);
  const signed = slot !== "legacy";
  requireSafe(targets.length === configs.length && targets.every(fn => {
    const vars = fn.Environment.Variables;
    return (configs[0].Role !== runtimeRole || fn.Role === runtimeRole)
      && vars.SQLITE_SIGNING_SLOT === slot
      && (signed ? fn.Role === runtimeRole && vars.SQLITE_SIGNING_KEY?.Ref === "SsmSqliteSigning" : vars.SQLITE_SIGNING_KEY === undefined);
  }), "Refusing a release with incompatible signing routes or a runtime role downgrade");
  if (!signed) {
    requireSafe(configs.every(cfg => cfg.Environment.Variables.JWT_SECRET === params.SsmJwtSecret),
      "JWT rotation must wait for independent storage credentials");
    return;
  }
  const paths = allowedSlots(stack);
  requireSafe(configs[0].Role === runtimeRole && paths.includes(current) && paths.includes(slot)
    && template.Metadata.SsmParameters.SsmSqliteSigning?.Path === signingPath(slot)
    && template.Parameters.SsmSqliteSigning?.NoEcho === true, "Signing slot has not been staged");
  const candidate = { SQLITE_SIGNING_SLOT: slot, SQLITE_SIGNING_KEY: params.SsmSqliteSigning, JWT_SECRET: env.JWT_SECRET };
  requireSafe(signingSlot(candidate) === slot && candidate.SQLITE_SIGNING_KEY !== params.SsmJwtSecret && env.SQLITE_SIGNING_SLOT === current
    && (slot === current ? candidate.SQLITE_SIGNING_KEY === env.SQLITE_SIGNING_KEY : candidate.SQLITE_SIGNING_KEY !== env.SQLITE_SIGNING_KEY),
  "Signing release requires a compatible baseline and matching, distinct keys");
  return candidate;
}

// Never replay an application request. Health is the only operation sent here.
export function probeSigning(env, aws = signingAws) {
  const slot = signingSlot(env);
  requireSafe(slot !== "legacy" && !!env.JWT_SECRET, "Expected independent storage credentials");
  privateFiles(file => {
    for (const kind of kinds) {
      const fn = storageRelay(kind, "", env);
      const input = { op: "health", church: churches[kind] };
      const cfg = aws("lambda", "get-function-configuration", "--function-name", fn);
      const vars = cfg.Environment?.Variables;
      requireSafe(cfg.State === "Active" && cfg.LastUpdateStatus === "Successful" && vars?.AUTH === storageAuth(kind, env)
        && !vars.MANAGE && !vars.JWT_SECRET, "Unexpected private relay configuration for " + kind);
      for (const reject of [false, true]) {
        const request = storageEnvelope(kind, input, reject ? { JWT_SECRET: env.JWT_SECRET } : env);
        const result = aws("lambda", "invoke", "--function-name", fn, "--payload",
          "fileb://" + file("request", JSON.stringify(request)), file("result"));
        let data;
        try { data = JSON.parse(readFileSync(file("result"))); } catch { throw Error("Invalid private relay response"); }
        const ok = kind === "directory" ? data.live === true && data.latest > 0 && data.weekly > 0
          : data.engine === "sqlite" && data.mtls && data.offsite && data.schemaVersion >= 1;
        const refused = data.ok === false && data.code === rejected[kind];
        requireSafe(result.StatusCode === 200 && !result.FunctionError && (reject ? refused : data.ok === true && ok),
          "Private relay " + (reject ? "rejection" : "health") + " check failed for " + kind);
      }
      console.log("Verified independent signed health and rejected legacy credentials for " + fn);
    }
  });
}
