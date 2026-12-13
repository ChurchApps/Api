const { readFileSync, readdirSync } = require("node:fs");
const { setTimeout: delay } = require("node:timers/promises");
const { join } = require("node:path");
const { createHash } = require("node:crypto");
const urls = JSON.parse(readFileSync("uploads.json"));
const dir = "/var/lib/church-store/backups";
async function put(url, body) {
  const result = await fetch(url, {
    method: "PUT",
    body,
    headers: { "if-none-match": "*", "x-amz-server-side-encryption": "AES256" },
    redirect: "error",
    signal: AbortSignal.timeout(20000),
  });
  if (!result.ok) throw Error("Snapshot rejected");
}
async function main() {
  await put(urls.ready, readFileSync("server.pem"));
  let previous = "";
  for (const pair of urls.backups) {
    let latest;
    while (!latest) {
      await delay(1000);
      if (!require("node:fs").existsSync(dir)) continue;
      const ids = readdirSync(dir);
      if (!ids?.length) continue;
      if (ids.length !== 1 || !/^[A-Za-z0-9_-]{11}$/.test(ids[0])) throw Error("Unexpected church");
      const next = readdirSync(join(dir, ids[0]))
        .filter((n) => /^[0-9T.]+Z-periodic-[0-9a-f-]+\.sqlite$/.test(n))
        .sort()
        .at(-1);
      if (!next || previous === next) continue;
      previous = next;
      latest = readFileSync(join(dir, ids[0], next));
    }
    await put(pair.file, latest);
    await put(pair.receipt, createHash("sha256").update(latest).digest("hex"));
  }
}
main().catch(() => {
  console.error("Canary upload failed");
  process.exitCode = 1;
});
