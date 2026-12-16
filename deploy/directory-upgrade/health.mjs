// Authenticate like the current web release. Keep responses and credentials off stdout.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { privateFiles, requireSafe, signingAws } from "../sqlite/signing.mjs";
import { signingSlot, storageEnvelope, storageRelay } from "../../src/shared/infrastructure/demo/storageSigning.ts";
import { latest } from "../../tools/shared-trial/schema.mjs";

export function health(stage, requireCurrent, aws = signingAws) {
  requireSafe(stage === "demo" || stage === "prod", "Invalid directory deployment");
  const prod = stage === "prod";
  return privateFiles(file => {
    let name = "api-demo-directory";
    let input = { op: "health" };
    if (prod) {
      const cfg = aws("lambda", "get-function-configuration", "--function-name", "api-Prod-web", "--query",
        "{state:State,update:LastUpdateStatus,slot:Environment.Variables.SQLITE_SIGNING_SLOT,key:Environment.Variables.SQLITE_SIGNING_KEY}");
      const env = { SQLITE_SIGNING_SLOT: cfg.slot, SQLITE_SIGNING_KEY: cfg.key };
      requireSafe(cfg.state === "Active" && cfg.update === "Successful" && signingSlot(env) !== "legacy",
        "Signed production directory routing is required");
      name = storageRelay("directory", "", env);
      input = storageEnvelope("directory", input, env);
    }
    const result = aws("lambda", "invoke", "--function-name", name,
      "--payload", "fileb://" + file("request", JSON.stringify(input)), file("result"));
    requireSafe(result.StatusCode === 200 && !result.FunctionError, "Directory relay unavailable");
    let data;
    try { data = JSON.parse(readFileSync(file("result"))); } catch { throw Error("Malformed health response"); }
    requireSafe(data?.ok === true && data.latest > 0 && data.weekly > 0 && data.bytes > 0
      && Number.isSafeInteger(data.version) && data.version > 0 && data.version <= latest
      && (!requireCurrent || data.version === latest)
      && (prod ? data.live === true && data.verseBytes > 0 : !data.live && !data.verseBytes),
    "Unexpected directory version, database placement or backup status");
    return data.version;
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  requireSafe(["before", "after"].includes(process.argv[3]), "Invalid health phase");
  console.log("Directory relay verified at schema version", health(process.argv[2], process.argv[3] === "after"));
}
