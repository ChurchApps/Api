const assert = require("node:assert/strict");
const { createHash, randomUUID } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { retainRolling } = require("./lifecycle.cjs");
const { receiptPath } = require("./s3-backup.cjs");
const { inventory, inspect, destination } = require("./prod/inactive/retention.cjs");

const id = "LAB00000001";
const receiptFor = (content) => ({
  sha256: createHash("sha256").update(content).digest("hex"),
  uploadedAt: new Date().toISOString(),
});
function fixture(t) {
  const root = fs.mkdtempSync("/tmp/church-retention-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, "backups", id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(root, id + ".sqlite"), "live");
  let counter = 0;
  const snapshot = (data, kind = "periodic") => {
    const file = path.join(
      dir,
      "20261215T125000." + String(counter++).padStart(3, "0") + "Z-" + kind + "-" + randomUUID() + ".sqlite",
    );
    fs.writeFileSync(file, data);
    return file;
  };
  const receipt = path.join(dir, ".rolling.json");
  const save = (patch = {}) =>
    fs.writeFileSync(
      receipt,
      JSON.stringify({ ...destination, current: receiptFor("current"), weekly: receiptFor("weekly"), ...patch }),
    );
  save();
  return { root, dir, snapshot, receipt, save };
}

test("inventory requires both canonical non-empty SHA256 keys and excludes dedicated workers", (t) => {
  const { root } = fixture(t);
  for (const name of ["churches", "weekly"]) {
    const object = (id, patch = {}) => ({
      Key: "production/" + name + "/" + id + ".sqlite",
      Size: 200,
      ChecksumAlgorithm: ["SHA256"],
      ...patch,
    });
    const Contents = [
      object("Hchi650pfrH"),
      object("2ZSd14aDYE4"),
      object("nope"),
      object("Bad/path"),
      object(id),
      object("5"),
      object("SHORT123"),
      object("6", { Size: 0 }),
      object("7", { ChecksumAlgorithm: ["SHA1"] }),
      object("8", { Key: "demo/" + name + "/8.sqlite" }),
    ];
    if (name === "weekly") Contents.push(object("9"));
    fs.writeFileSync(path.join(root, name + ".json"), JSON.stringify({ Contents }));
  }
  inventory(root);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, "paired.json"))), ["5", id, "SHORT123"]);
});

test("audit matches prune, preserves special, divergent, protected and unknown files, then reruns safely", async (t) => {
  const { root, dir, snapshot } = fixture(t);
  const a = snapshot("current"),
    b = snapshot("weekly"),
    legacy = snapshot("current");
  fs.writeFileSync(receiptPath(legacy), "{}");
  const preserve = [
    legacy,
    snapshot("different"),
    snapshot("current", "pre-upgrade"),
    snapshot("current", "pre-restore"),
    snapshot("current", "arbitrary"),
    snapshot("current"),
  ];
  const before = fs.readdirSync(dir);
  const audit = await inspect(root, [id, "55"], "retention-audit", retainRolling);
  assert.equal(audit.live, 1);
  assert.equal(audit.verified, 1);
  assert.equal(audit.eligible, 2);
  assert.equal(audit.bytes, (fs.statSync(a).blocks + fs.statSync(b).blocks) * 512);
  assert.equal(audit.removed, 0);
  assert.equal(audit.divergent, 1);
  assert.deepEqual(fs.readdirSync(dir), before);
  const prune = await inspect(root, [id], "retention-prune", retainRolling);
  assert.equal(prune.removed, 2);
  assert.equal(prune.bytes, audit.bytes);
  for (const file of preserve) assert(fs.existsSync(file));
  assert(!fs.existsSync(a) && !fs.existsSync(b));
  assert.equal((await inspect(root, [id], "retention-prune", retainRolling)).removed, 0);
  await assert.rejects(inspect(root, [id, "../"], "retention-prune", retainRolling), /Invalid scan/);
  await assert.rejects(inspect(root, [id], "erase", retainRolling), /Invalid scan/);
});

test("a two-week receipt never makes another local file eligible", async (t) => {
  const { dir, snapshot, save } = fixture(t);
  const older = snapshot("biweekly");
  const superseded = snapshot("weekly");
  snapshot("current");
  save({ biweekly: { ...receiptFor("biweekly"), uploadedAt: "2026-01-01T00:00:00Z" } });
  const result = await retainRolling(dir, destination, { apply: true });
  assert.deepEqual([result.removed, result.divergent], [1, 1]);
  assert(fs.existsSync(older) && !fs.existsSync(superseded));
});

test("missing, invalid, stale, mismatched or unconfirmed receipts prevent cleanup", async (t) => {
  const { dir, snapshot, save, receipt } = fixture(t);
  const first = snapshot("weekly");
  snapshot("current");
  for (const patch of [
    { stage: "demo" },
    { bucket: "wrong" },
    { current: null },
    { weekly: null },
    { weekly: { ...receiptFor("weekly"), uploadedAt: "2020-01-01T00:00:00Z" } },
    { current: receiptFor("mismatch") },
  ]) {
    save(patch);
    assert.equal((await retainRolling(dir, destination, { apply: true })).removed, 0);
  }
  fs.writeFileSync(receipt, "{");
  assert.equal((await retainRolling(dir, destination, { apply: true })).removed, 0);
  fs.unlinkSync(receipt);
  assert.equal((await retainRolling(dir, destination, { apply: true })).removed, 0);
  assert(fs.existsSync(first));
});

test("reject links, sidecars, and a receipt changing while the digest is read", async (t) => {
  const { root, dir, snapshot, save } = fixture(t);
  const first = snapshot("weekly");
  const latest = snapshot("current");
  const run = () => retainRolling(dir, destination, { apply: true });
  const race = run();
  save({ weekly: null });
  assert.equal((await race).removed, 0);
  save();
  fs.writeFileSync(first + "-shm", "foo");
  await assert.rejects(run(), /sidecar/);
  fs.unlinkSync(first + "-shm");
  fs.linkSync(first, path.join(root, "preserve"));
  assert.equal((await run()).removed, 0);
  fs.unlinkSync(first);
  fs.symlinkSync(latest, first);
  await assert.rejects(run(), /regular file/);
  fs.symlinkSync(dir, path.join(root, "link"));
  assert.equal((await retainRolling(path.join(root, "link"), destination, { apply: true })).removed, 0);
  assert(fs.existsSync(latest));
});
