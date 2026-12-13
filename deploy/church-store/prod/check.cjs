const { run } = require("../replacement-check.cjs");
const { join, resolve } = require("node:path");
const { mkdirSync, readFileSync } = require("node:fs");
const assert = require("node:assert/strict");
async function check(root, release, sha) {
  const receipt = JSON.parse(readFileSync(join(root, "receipt.json")));
  assert(receipt.release === release && /^[a-f0-9]{40}$/.test(release));
  const target = join(root, "recovered");
  mkdirSync(target, { mode: 0o700 });
  const result = await run(receipt, join(root, "source.sqlite"), target, sha);
  assert(
    result.restored && result.restart && result.writePersisted && result.tables === receipt.tables && result.rows === 4,
  );
  console.log("Verified independent restore, permissions and restart persistence across", result.tables, "tables");
}
if (require.main === module)
  check(resolve(process.argv[2]), process.argv[3], process.argv[4]).catch(() => {
    console.error("Independent production staging restore failed");
    process.exitCode = 1;
  });
module.exports = { check };
