import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { setTimeout } from "node:timers/promises";

const [dir, release] = process.argv.slice(2);
const auth = readFileSync(dir + "/auth");
const church = "REGCHECK001";
const rejected = { ok: false, code: "STORE_REJECTED" };

function call(input, { key = auth, until = Date.now() + 25000 } = {}) {
  const body = JSON.stringify({ input, until });
  const mac = createHmac("sha256", key).update(body).digest("hex");
  writeFileSync(dir + "/request", JSON.stringify({ body, mac }));
  const reply = JSON.parse(
    execFileSync("aws", [
      "lambda", "invoke", "--function-name", "api-Prod-church-store", "--qualifier", "4",
      "--payload", "fileb://" + dir + "/request", dir + "/response",
    ]),
  );
  assert(reply.StatusCode === 200 && !reply.FunctionError);
  return JSON.parse(readFileSync(dir + "/response"));
}

const health = { op: "health", church };
let result = call(health);
for (let attempt = 0; !result.ok && attempt < 5; attempt++) {
  await setTimeout(2000);
  result = call(health);
}
assert(result.ok && result.mtls && result.offsite && result.rollingBackups && result.canonicalCreate &&
  result.engine === "sqlite" && result.schemaVersion >= 1 && result.release === release);

assert.deepEqual(call(health, { key: "invalid key" }), rejected);
assert.deepEqual(call(health, { until: Date.now() - 60000 }), rejected);
for (const church of ["Hchi650pfrH", "2ZSd14aDYE4", "1", "12", "123", "Old12345"]) {
  assert.deepEqual(call({ op: "create", church }), rejected);
}
assert.deepEqual(call({ op: "ironBackup", church: "REGPROBE001" }), rejected);
assert.deepEqual(call({ op: "create", church: "REGPROBE001", layout: [] }), rejected);
console.log("Verified signed mTLS health, trusted schema creation and reserved church and operation guards");
