// Read-only. Only fixed aggregate fields can reach the logs. A signed response
// supplies the release pinned by the private installer, never code or a path.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { privateFiles, requireSafe as guard, runtimeRole, signingAws as aws } from "./signing.mjs";
import { storageEnvelope, storageRelay } from "../../src/shared/infrastructure/demo/storageSigning.ts";
import lifecycle from "../church-store/lifecycle.cjs";

const targets = {
  registrations: ["church-store", "REGCHECK001"],
  pilot: ["church-pilot", "2ZSd14aDYE4"],
  ironwood: ["ironwood-store", "Hchi650pfrH"]
};
export function check(data, phase, release) {
  guard(data?.ok === true && data.engine === "sqlite" && data.mtls === true && data.rollingBackups === true &&
    /^[a-f0-9]{40}$/.test(data.release) && Number.isInteger(data.schemaVersion) && data.schemaVersion >= 3,
  "Unexpected worker identity or backup state");
  if (!phase) return data.release;
  guard((!release || data.release === release) && data.indexPhase === phase &&
    data.schemaVersion === lifecycle.schemaMigrations.at(-1).version, "Worker release or schema differs");
  const status = data.schemaMaintenance;
  guard(status && status.enabled === (phase === "all") && typeof status.active === "boolean", "Wrong worker scheduler state");
  if (release) guard(status.mode === "on-access", "Expected access-triggered index maintenance");
  const counts = {};
  for (const key of ["checked","upgraded","current","deferred","failed","retries","remaining","passes","unresolved","persistent"]) {
    guard(Number.isSafeInteger(status[key]) && status[key] >= 0, "Unknown scheduler counters");
    counts[key] = status[key];
  }
  if (status.mode === "on-access") console.log("Verified on-access index maintenance");
  console.log("Verified worker schema", data.schemaVersion, "phase", phase, "active", status.active, JSON.stringify(counts));
  guard(!counts.persistent, "Automatic SQLite upgrades need attention after repeated failures");
  return counts;
}

function read(stage, target, cfg) {
  const [kind, church] = targets[target];
  const env = cfg.Environment.Variables;
  const prod = stage === "Prod";
  guard(env.STAGE === stage && (!prod || (cfg.Role === runtimeRole && ["a","b"].includes(env.SQLITE_SIGNING_SLOT))),
    "Unverified signing route");
  const fn = prod ? storageRelay(kind, "", env) : "api-demo-church-store";
  const input = { op: "health", church };
  return privateFiles(file => {
    const payload = file("request", JSON.stringify(prod ? storageEnvelope(kind, input, env) : input));
    const reply = file("reply");
    const result = aws("lambda", "invoke", "--function-name", fn, "--payload", "fileb://" + payload, reply);
    guard(result.StatusCode === 200 && !result.FunctionError, "Worker health unavailable");
    try { return JSON.parse(readFileSync(reply)); } catch { throw Error("Invalid worker probe"); }
  });
}

async function main(action) {
  const { STAGE: stage, TARGET: selected = "registrations", GITHUB_SHA, GITHUB_REF, GITHUB_REPOSITORY, GITHUB_ACTIONS } = process.env;
  guard(GITHUB_ACTIONS === "true" && GITHUB_REPOSITORY === "ChurchApps/Api" && GITHUB_REF === "refs/heads/main"
    && ["demo", "Prod"].includes(stage) && ["prior","verify","watch"].includes(action) && Object.hasOwn(targets, selected)
    && aws("sts", "get-caller-identity").Account === "428019619026", "Invalid health probe scope");
  const cfg = aws("lambda", "get-function-configuration", "--function-name", "api-" + stage + "-web");
  const watch = action === "watch";
  for (const target of watch && stage === "Prod" ? Object.keys(targets) : [selected]) {
    const phase = process.env.INDEX_PHASE || "all";
    for (let attempt=1; ; attempt++) {
      try {
        const data = read(stage, target, cfg);
        if (action === "prior") return console.log(check(data));
        console.log("Checking", target);
        check(data, phase, watch ? undefined : (process.env.EXPECTED_WORKER || GITHUB_SHA));
        break;
      } catch (error) {
        if (attempt >= 3) throw error;
        await delay(2500);
      }
    }
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main(process.argv[2]);
