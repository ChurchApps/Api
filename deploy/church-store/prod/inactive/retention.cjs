const fs = require("node:fs");
const path = require("node:path");

const allowed = (id) =>
  /^(?:[1-9][0-9]{0,2}|[a-zA-Z0-9_-]{8}(?:[a-zA-Z0-9_-]{3})?)$/.test(id) &&
  id !== "Hchi650pfrH" &&
  id !== "2ZSd14aDYE4";
const destination = { stage: "production", bucket: "api-prod-church-rolling-428019619026-us-east-2" };

function inventory(dir) {
  const slot = (name) => {
    const list = JSON.parse(fs.readFileSync(path.join(dir, name + ".json"), "utf8"));
    const keys = new Set();
    for (const obj of list.Contents) {
      const id = path.basename(obj.Key, ".sqlite");
      if (
        allowed(id) &&
        obj.Key === "production/" + name + "/" + id + ".sqlite" &&
        obj.Size > 0 &&
        obj.ChecksumAlgorithm?.includes("SHA256")
      )
        keys.add(id);
    }
    return keys;
  };
  const current = slot("churches"),
    weekly = slot("weekly");
  const paired = [...current].filter((id) => weekly.has(id)).sort();
  if (!paired.length) throw Error("Missing verified S3 inventory");
  fs.writeFileSync(path.join(dir, "paired.json"), JSON.stringify(paired), { flag: "wx", mode: 0o600 });
  console.log("Rolling S3 slots", { current: current.size, weekly: weekly.size, paired: paired.length });
}

async function inspect(root, paired, operation, retainRolling) {
  if (
    !["retention-audit", "retention-prune"].includes(operation) ||
    !Array.isArray(paired) ||
    !paired.every((id) => typeof id === "string" && allowed(id))
  )
    throw Error("Invalid scan");
  const backups = path.join(root, "backups");
  if (!fs.lstatSync(root).isDirectory() || !fs.lstatSync(backups).isDirectory()) throw Error("Invalid backup root");
  const totals = {
    paired: paired.length,
    processed: 0,
    live: 0,
    verified: 0,
    eligible: 0,
    bytes: 0,
    removed: 0,
    divergent: 0,
    errors: 0,
  };
  const until = Date.now() + 1250_000;
  for (const id of paired) {
    if (Date.now() > until) break;
    totals.processed++;
    try {
      if (!fs.lstatSync(path.join(root, id + ".sqlite"), { throwIfNoEntry: false })?.isFile()) continue;
      totals.live++;
      const dir = path.join(backups, id);
      if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) continue;
      const result = await retainRolling(dir, destination, { apply: operation === "retention-prune" });
      for (const key of ["verified", "eligible", "bytes", "removed", "divergent"]) totals[key] += Number(result[key]);
    } catch {
      totals.errors++;
    }
  }
  return totals;
}

async function main() {
  const operation = process.argv[2];
  if (operation === "inventory") return inventory(process.argv[3]);
  const { retainRolling } = require("./lifecycle.cjs");
  const totals = await inspect("/var/lib/church-store", require("./paired.json"), operation, retainRolling);
  console.log(operation, JSON.stringify({ ...totals, eligibleMiB: Math.floor(totals.bytes / 1048576) }));
  if (totals.errors || totals.processed !== totals.paired) process.exitCode = 1;
}
if (require.main === module)
  main().catch(() => {
    console.error("Retention operation stopped");
    process.exitCode = 1;
  });
module.exports = { inventory, inspect, destination };
