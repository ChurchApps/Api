// Streamed over a private, host-key-verified tunnel as the worker service user.
// Only link verified standalone files. Replacement is restricted to identical, untouched unpublished seeds.
const fs = require("node:fs"),
  assert = require("node:assert/strict");
const { createHash, randomUUID } = require("node:crypto");
const { gunzipSync } = require("node:zlib");
const { DatabaseSync } = require("node:sqlite");
const lifecycle = require("/opt/church-store/lifecycle.cjs");
const root = "/var/lib/church-store";
let desired;
const sha = (b) => createHash("sha256").update(b).digest("hex");
function sync(p) {
  const fd = fs.openSync(p, "r");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}
async function install(item) {
  const { id, url, size, packed } = item;
  assert(/^(?:[1-9][0-9]{0,2}|[a-zA-Z0-9_-]{8}(?:[a-zA-Z0-9_-]{3})?)$/.test(id) && !/^(Hchi650pfrH|2ZSd14aDYE4|REGCHECK001)$/i.test(id));
  const dest = root + "/" + id + ".sqlite";
  const files = ["-wal", "-shm", "-journal"];
  const dir = root + "/backups/" + id;
  const receipt = dir + "/.rolling.json";
  function validateSeed() {
    assert(item.previous && item.previous.sha !== item.sha);
    const saved = JSON.parse(fs.readFileSync(receipt, "utf8"));
    assert(saved.bucket === request.rolling && saved.stage === "production");
    assert(saved.current.sha256 === item.previous.sha && saved.weekly.sha256 === item.previous.sha);
    assert(fs.lstatSync(dest).isFile() && sha(fs.readFileSync(dest)) === item.previous.sha);
    assert(files.every((s) => !fs.existsSync(dest + s)) && lifecycle.revision(dest) === saved.current.revision);
  }
  // A capacity check can stop a transfer after S3 staging but before
  // any local state exists. Only a completely empty target can be
  // initialized on refresh. Any partial installation must fail closed.
  const pristine = () => [dest, dir, ...files.map(s => dest + s)].every(
    p => fs.lstatSync(p, { throwIfNoEntry: false }) === undefined
  );
  if (request.inspect) {
    assert(item.previous && item.previous.sha !== item.sha);
    if (!pristine()) validateSeed();
    return;
  }
  const u = new URL(url);
  assert(/^https:\/\/api-prod-church-storage-bucket-[a-z0-9]+\.s3\.us-east-2\.amazonaws\.com$/.test(u.origin));
  assert(u.pathname === "/staging/inactive/" + request.token + "/" + id + ".sqlite.gz");
  assert(files.every((s) => !fs.existsSync(dest + s)));
  const temp = root + "/.incoming-" + randomUUID();
  try {
    const r = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(20000) });
    assert(r.ok && r.headers.get("x-amz-server-side-encryption") === "AES256" && r.headers.get("x-amz-version-id"));
    const bytes = Buffer.from(await r.arrayBuffer());
    assert.equal(sha(bytes), packed);
    assert(Number.isSafeInteger(size) && size > 0 && size <= request.maxSnapshotBytes);
    const plain = gunzipSync(bytes, { maxOutputLength: size });
    assert(plain.length === size && sha(plain) === item.sha);
    fs.writeFileSync(temp, plain, { flag: "wx", mode: 0o600 });
    sync(temp);
    const db = new DatabaseSync(temp, { readOnly: true });
    try {
      const meta = lifecycle.verify(db, id);
      assert(!meta.legacy && [2, 3].includes(meta.version) && meta.layout.length === 134);
      assert(!lifecycle.planUpgrade(id, meta.layout, desired) && !lifecycle.planUpgrade(id, desired, meta.layout));
      assert.equal(db.prepare("PRAGMA page_size").get().page_size, 2048);
      assert.equal(db.prepare("PRAGMA journal_mode").get().journal_mode, "delete");
    } finally {
      db.close();
    }
    const initialize = item.previous && pristine();
    fs.mkdirSync(dir, { mode: 0o700, recursive: true });
    const stamp = { sha256: item.sha, uploadedAt: new Date().toISOString() };
    if (item.previous && !initialize) {
      validateSeed();
      fs.renameSync(temp, dest);
      const next = receipt + "." + randomUUID();
      fs.writeFileSync(
        next,
        JSON.stringify({
          bucket: request.rolling,
          stage: "production",
          current: { ...stamp, revision: lifecycle.revision(dest) },
          weekly: stamp,
        }),
        { flag: "wx", mode: 0o600 }
      );
      sync(next);
      fs.renameSync(next, receipt);
      sync(dir);
    } else if (!fs.existsSync(receipt)) {
      assert(!fs.existsSync(dest));
      fs.writeFileSync(
        receipt,
        JSON.stringify({ bucket: request.rolling, stage: "production", current: stamp, weekly: stamp }),
        { flag: "wx", mode: 0o600 }
      );
      sync(receipt);
      sync(dir);
    }
    if (!fs.existsSync(dest)) {
      fs.linkSync(temp, dest);
      fs.unlinkSync(temp);
      const saved = JSON.parse(fs.readFileSync(receipt, "utf8"));
      assert.equal(saved.current.sha256, item.sha);
      saved.current.revision = lifecycle.revision(dest);
      const next = receipt + "." + randomUUID();
      fs.writeFileSync(next, JSON.stringify(saved), { flag: "wx", mode: 0o600 });
      sync(next);
      fs.renameSync(next, receipt);
      sync(dir);
    }
    assert(fs.lstatSync(dest).isFile() && sha(fs.readFileSync(dest)) === item.sha);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}
async function main() {
  desired = lifecycle.configuredLayout("/opt/church-store/layout.json");
  const space = fs.statfsSync(root);
  const available = space.bavail * space.bsize;
  assert(
    space.blocks * space.bsize >= 60 * 1024 ** 3 &&
      available > 12 * 1024 ** 3 + request.items.reduce((n, x) => n + x.size * 2, 0)
  );
  assert(/^[a-f0-9]{32}$/.test(request.token) && request.items.length <= 200);
  const queue = request.items.slice();
  await Promise.all(
    [0, 1, 2].map(async () => {
      while (queue.length) await install(queue.shift());
    })
  );
  sync(root + "/backups");
  sync(root);
  console.log(
    JSON.stringify({
      installed: request.items.length,
      digest: sha(JSON.stringify(request.items.map((x) => x.sha))),
      freeGiB: Math.floor(available / 1024 ** 3),
    })
  );
}
main().catch((e) => {
  const loc = e.stack?.match(/(lifecycle\.cjs|s3-backup\.cjs):(\d+)/);
  console.error(
    "Private installation stopped",
    e.code || e.name,
    e.stack?.match(/\[stdin\]:(\d+)/)?.[1] || 0,
    loc?.[1] || "input",
    loc?.[2] || 0
  );
  process.exitCode = 1;
});
