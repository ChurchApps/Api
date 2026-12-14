import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
const [dir] = process.argv.slice(2);
const church = "Hchi650pfrH";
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
    "api-Prod-ironwood-store",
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
assert(call({ op: "ironBackup", church }).code === "PILOT_REJECTED");
assert(call({ op: "create", church }).code === "PILOT_REJECTED");
console.log("Web credential cannot import, create or manage Ironwood storage");
