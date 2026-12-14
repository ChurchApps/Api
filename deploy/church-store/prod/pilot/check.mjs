import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
const [dir] = process.argv.slice(2);
const church = "2ZSd14aDYE4";
function call(input) {
  const body = JSON.stringify({ input, until: Date.now() + 25000 });
  const mac = createHmac("sha256", readFileSync(dir + "/auth"))
    .update(body)
    .digest("hex");
  writeFileSync(dir + "/request", JSON.stringify({ body, mac }));
  execFileSync("aws", [
    "lambda",
    "invoke",
    "--function-name",
    "api-Prod-church-pilot",
    "--qualifier",
    "1",
    "--payload",
    "fileb://" + dir + "/request",
    dir + "/response",
  ]);
  return JSON.parse(readFileSync(dir + "/response"));
}
const result = call({ op: "health", church });
assert(result.ok && result.mtls && result.offsite && result.engine === "sqlite" && result.schemaVersion >= 1);
assert(call({ op: "health", church: "CHU00000001" }).code === "PILOT_REJECTED");
console.log("Signed private bridge reached SQLite with mTLS and offsite backups enabled. Second church rejected.");
if (process.argv[4] === "activate") {
  const { seed } = await import("./seed.mjs");
  await seed(call, JSON.parse(readFileSync(process.env.RUNNER_TEMP + "/mirror.json")));
  const { checkSnapshot } = await import("./snapshot.mjs");
  await checkSnapshot(process.argv[3], dir);
}
