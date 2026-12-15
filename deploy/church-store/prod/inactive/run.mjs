import { cohorts, batches, maxSnapshotBytes } from "./cohort.mjs";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createHmac, randomBytes, createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { S3Client, PutObjectCommand, GetObjectCommand, HeadObjectCommand, CopyObjectCommand } from "@aws-sdk/client-s3";
import { LambdaClient, InvokeCommand } from "@aws-sdk/client-lambda";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
const [dir, fn, action] = process.argv.slice(2);
const region = "us-east-2";
assert(
  process.env.GITHUB_ACTIONS === "true" &&
    process.env.GITHUB_REF === "refs/heads/main" &&
    process.env.AWS_REGION === region
);
const limits = {
  rehearse: 8,
  first: 1,
  pilot: 24,
  expand: 400,
  remaining: 9212,
  refresh: 100,
  month: cohorts.month.limit,
  "month-refresh": 100,
  all: cohorts.all.limit,
  "all-check": cohorts.all.limit,
  "all-refresh": 100,
  week: cohorts.week.limit,
  "week-refresh": 100,
};
assert(Object.hasOwn(limits, action));
const cohort = cohorts[action.replace(/-(refresh|check)$/, "")];
const allChurches = cohort === cohorts.all;
const refresh = action === "refresh" || action.endsWith("-refresh");
const data = (name) => JSON.parse(readFileSync(dir + "/" + name));
const config = data("input"),
  key = readFileSync(dir + "/secret");
let token = randomBytes(16).toString("hex");
const lambda = new LambdaClient({ region, maxAttempts: 1, requestHandler: { requestTimeout: 500000 } });
const s3 = new S3Client({ region, requestChecksumCalculation: "WHEN_REQUIRED" });
const worker = existsSync(dir + "/worker") ? data("worker") : null;
let phase = "init";
const question = async (step, items = []) => {
  phase = step;
  const body = JSON.stringify({ ...config, items, step, token, until: Date.now() + 60000 });
  const mac = createHmac("sha256", key).update(body).digest("hex");
  const result = await lambda.send(
    new InvokeCommand({ FunctionName: fn + ":1", Payload: Buffer.from(JSON.stringify({ body, mac })) })
  );
  assert(!result.FunctionError && result.StatusCode === 200);
  const answer = JSON.parse(Buffer.from(result.Payload).toString());
  if (!answer.ok) {
    console.error("Guard stopped", step, answer.phase, answer.why, answer.code, answer.line);
    throw Error("guard");
  }
  return answer;
};
const incoming = (id) => ({ Bucket: worker.bucket, Key: "staging/inactive/" + token + "/" + id + ".sqlite.gz" });
const getUrl = (id) => getSignedUrl(s3, new GetObjectCommand(incoming(id)), { expiresIn: 1200 });
async function prepare(record) {
  const { id, packed } = record;
  const src = incoming(id);
  const expected = Buffer.from(packed, "hex").toString("base64");
  const conditions = {};
  if (record.previous) {
    assert(refresh || allChurches);
    // Only replace identical, unpublished migration seeds. The immutable private
    // staging copy of the prior bytes was verified before restaging.
    for (const slot of ["churches", "weekly"]) {
      const old = await s3.send(
        new HeadObjectCommand({
          Bucket: worker.rolling,
          Key: "production/" + slot + "/" + id + ".sqlite",
          ChecksumMode: "ENABLED",
        })
      );
      assert(
        old.ServerSideEncryption === "AES256" &&
          !old.VersionId &&
          old.ETag &&
          old.ChecksumSHA256 === Buffer.from(record.previous.packed, "hex").toString("base64")
      );
      conditions[slot] = { IfMatch: old.ETag };
    }
  }
  for (const slot of ["churches", "weekly"]) {
    const dest = { Bucket: worker.rolling, Key: "production/" + slot + "/" + id + ".sqlite" };
    try {
      await s3.send(
        new CopyObjectCommand({
          ...dest,
          ...(conditions[slot] ?? { IfNoneMatch: "*" }),
          ServerSideEncryption: "AES256",
          MetadataDirective: "REPLACE",
          ContentType: "application/gzip",
          ContentDisposition: "attachment; filename=" + id + ".sqlite.gz",
          CopySource: src.Bucket + "/" + src.Key,
          ChecksumAlgorithm: "SHA256",
        })
      );
    } catch (error) {
      if (error.$metadata?.httpStatusCode !== 412) throw error;
    }
    const check = await s3.send(new HeadObjectCommand({ ...dest, ChecksumMode: "ENABLED" }));
    assert(!check.VersionId && check.ServerSideEncryption === "AES256" && check.ChecksumSHA256 === expected);
  }
  return { ...record, seedToken: token, url: await getUrl(id) };
}
function install(items, inspect = false) {
  const { instance, endpoint, rolling } = worker;
  assert(/^i-[a-f0-9]+$/.test(instance) && /^eice-[a-f0-9]+$/.test(endpoint));
  const source =
    "const request=" +
    JSON.stringify({ items, token, rolling, inspect, maxSnapshotBytes }) +
    ";\n" +
    readFileSync(new URL("./install.cjs", import.meta.url), "utf8");
  const ok = execFileSync("aws", [
    "ec2-instance-connect",
    "send-ssh-public-key",
    "--instance-id",
    instance,
    "--instance-os-user",
    "ec2-user",
    "--ssh-public-key",
    "file://" + dir + "/key.pub",
    "--query",
    "Success",
    "--output",
    "json",
  ]);
  assert(JSON.parse(ok) === true);
  const out = execFileSync(
    "ssh",
    [
      "-F",
      "/dev/null",
      "-T",
      "-i",
      dir + "/key",
      "-o",
      "IdentitiesOnly=yes",
      "-o",
      "BatchMode=yes",
      "-o",
      "StrictHostKeyChecking=yes",
      "-o",
      "UserKnownHostsFile=" + dir + "/known_hosts",
      "-o",
      "GlobalKnownHostsFile=/dev/null",
      "-o",
      "HostKeyAlgorithms=ssh-ed25519",
      "-o",
      "ProxyCommand=aws ec2-instance-connect open-tunnel --instance-id " +
        instance +
        " --instance-connect-endpoint-id " +
        endpoint +
        " --max-tunnel-duration 300",
      "-o",
      "ConnectTimeout=30",
      "ec2-user@" + instance,
      "cd /opt/church-store && sudo -n runuser -u church-store -- /opt/church-store/node --input-type=commonjs -",
    ],
    { input: source, timeout: 285000, stdio: ["pipe", "pipe", "pipe"] }
  );
  const result = JSON.parse(out);
  assert(
    result.installed === items.length &&
      result.digest ===
        createHash("sha256")
          .update(JSON.stringify(items.map((x) => x.sha)))
          .digest("hex")
  );
  console.log(
    inspect
      ? "Verified unpublished seed revisions, free GiB"
      : "Installed verified files on retained worker volume, free GiB",
    result.freeGiB
  );
}
async function uploadTargets(stale) {
  return Promise.all(
    stale.map(async ({ id }) => ({
      id,
      url: await getSignedUrl(
        s3,
        new PutObjectCommand({ ...incoming(id), IfNoneMatch: "*", ServerSideEncryption: "AES256" }),
        { expiresIn: 1000 }
      ),
    }))
  );
}
async function stage(ids) {
  const inputs = [];
  for (let i = 0; i < ids.length; i += 10)
    inputs.push(
      ...(await Promise.all(
        ids.slice(i, i + 10).map(async (id) => {
          // schema_migrations.appliedAt makes otherwise identical snapshots differ on retry.
          // Reuse an existing seed only after full validation against the live source.
          const key = "production/churches/" + id + ".sqlite";
          let old;
          try {
            old = await s3.send(new HeadObjectCommand({ Bucket: worker.rolling, Key: key, ChecksumMode: "ENABLED" }));
          } catch (error) {
            if (error.$metadata?.httpStatusCode !== 404) throw error;
          }
          if (old) {
            assert(old.ChecksumSHA256 && old.ServerSideEncryption === "AES256" && !old.VersionId);
            const copy = await s3.send(
              new CopyObjectCommand({
                ...incoming(id),
                CopySource: worker.rolling + "/" + key,
                CopySourceIfMatch: old.ETag,
                IfNoneMatch: "*",
                ServerSideEncryption: "AES256",
                ChecksumAlgorithm: "SHA256",
              })
            );
            assert(copy.VersionId && copy.CopyObjectResult?.ChecksumSHA256 === old.ChecksumSHA256);
            return { id, url: await getUrl(id), reuse: Buffer.from(old.ChecksumSHA256, "base64").toString("hex") };
          }
          return {
            id,
            url: await getSignedUrl(
              s3,
              new PutObjectCommand({ ...incoming(id), IfNoneMatch: "*", ServerSideEncryption: "AES256" }),
              { expiresIn: 1000 }
            ),
          };
        })
      ))
    );
  const { records: results } = await question("stage", inputs);
  assert.deepEqual(
    results.map((x) => x.id),
    ids
  );
  if (refresh) {
    assert(results.every((item) => item.hold));
    const stale = results.filter((item) => item.previous);
    assert(stale.length > 0 && stale.length <= 10);
    token = randomBytes(16).toString("hex");
    const fresh = await question("stage", await uploadTargets(stale));
    assert.deepEqual(
      fresh.records.map((record) => record.id),
      stale.map((record) => record.id)
    );
    for (const [i, item] of stale.entries()) {
      assert(!fresh.records[i].hold);
      delete item.hold;
      Object.assign(item, fresh.records[i]);
    }
  }
  const records = results.filter((record) => !record.hold);
  assert(records.every((r) => r.size > 0 && r.size <= maxSnapshotBytes));
  for (const { id, hold } of results)
    if (hold) {
      assert((cohort || ["remaining", "refresh"].includes(action)) && /^[a-zA-Z.]+$/.test(hold) && !held.has(id));
      held.set(id, hold);
    }
  if (records.length !== results.length) console.log("Held on MySQL for review", JSON.stringify(summary()));
  if (!records.length) return [];
  if (refresh) {
    phase = "inspect";
    install(records, true);
  }
  phase = "backups";
  const items = [];
  for (let i = 0; i < records.length; i += 8) items.push(...(await Promise.all(records.slice(i, i + 8).map(prepare))));
  console.log("Verified both encrypted gzip backup slots and SHA-256 digests");
  phase = "install";
  install(items);
  return items;
}
// Sample the real API path on both sides of the cutover. Only compare in memory.
async function publicSample(id) {
  const r = await fetch("https://api.churchapps.org/membership/settings/public/" + id, {
    redirect: "error",
    signal: AbortSignal.timeout(20000),
    cache: "no-store",
  });
  assert.equal(r.status, 200);
  const payload = await r.json();
  assert(payload && typeof payload === "object" && !Array.isArray(payload) && !payload.error);
  return createHash("sha256")
    .update(JSON.stringify(Object.entries(payload).sort(([a], [b]) => a.localeCompare(b))))
    .digest("hex");
}

const held = new Map();
const summary = () =>
  Object.fromEntries(
    [...new Set(held.values())].map((reason) => [reason, [...held.values()].filter((v) => v === reason).length])
  );
const paused = new Map();
let count = 0,
  rows = 0;
async function finish(batch) {
  const { items, ready, samples } = batch;
  await sleep(Math.max(0, ready - Date.now()));
  let result = await question("publish", items);
  if (allChurches && result.published === 0 && result.changed?.length) {
    const stale = items.filter((item) => result.changed.includes(item.id));
    assert.deepEqual(
      stale.map((x) => x.id),
      result.changed
    );
    // Retain the immutable originals. Replace only unpublished copies whose
    // S3 checksums and EC2 revision still match the first staging pass.
    token = randomBytes(16).toString("hex");
    const { records } = await question("restage", await uploadTargets(stale));
    assert.deepEqual(
      records.map((r) => r.id),
      result.changed
    );
    for (const [i, record] of records.entries()) {
      const old = stale[i];
      assert(!record.hold && record.fingerprint !== old.fingerprint);
      record.previous = { sha: old.sha, packed: old.packed };
    }
    phase = "inspect";
    install(records, true);
    phase = "backups";
    const replacements = [];
    for (const record of records) replacements.push(await prepare(record));
    phase = "install";
    install(replacements);
    for (const [i, old] of stale.entries()) Object.assign(old, replacements[i]);
    console.log("Verified refreshed files for writes during drain", stale.length);
    result = await question("publish", items);
  }
  assert.equal(result.published, items.length);
  for (const { id } of items) paused.delete(id);
  const checked = await question(
    "verify",
    items.map(({ id }) => ({ id }))
  );
  assert.equal(checked.verified, items.length);
  phase = "public-after";
  for (const [id, before] of samples) assert.equal(await publicSample(id), before);
  console.log("Verified matching public API responses", samples.size);
  count += items.length;
  rows += items.reduce((sum, r) => sum + r.rows, 0);
  console.log("Verified published files, directory assignments and zero remaining projected MySQL rows", count, rows);
}
async function main() {
  const initial = await question("plan");
  const { ids, done } = initial;
  assert(ids.every((id) => /^(?:[1-9][0-9]{0,2}|[a-zA-Z0-9_-]{8}(?:[a-zA-Z0-9_-]{3})?)$/.test(id)));
  if (cohort) {
    assert(
      initial.cutoff === cohort.cutoff &&
        done >= cohort.baseline &&
        done + initial.eligible <= cohort.baseline + cohort.limit
    );
    assert(ids.every((id) => Number.isSafeInteger(initial.sizes[id]) && initial.sizes[id] >= 0));
  } else assert(ids.length + done <= 9212);
  const selected = ids.slice(0, limits[action]);
  if (action === "all-check") {
    assert(!worker && selected.length && selected.length === initial.eligible);
    let largest = 0,
      totalBytes = 0;
    for (const group of batches(selected, initial.sizes, false, 25)) {
      const { records } = await question(
        "rehearse",
        group.map((id) => ({ id }))
      );
      assert.deepEqual(
        records.map((r) => r.id),
        group
      );
      for (const r of records) {
        if (r.hold) held.set(r.id, r.hold);
        else {
          count++;
          rows += r.rows;
          largest = Math.max(largest, r.size);
          totalBytes += r.size;
        }
      }
    }
    assert.equal(count + held.size, selected.length);
    console.log(
      "Verified private read-only transfer rehearsal",
      count,
      "files",
      rows,
      "rows, largest bytes",
      largest,
      "total bytes",
      totalBytes
    );
    if (held.size) console.log("Total held on MySQL for review", held.size, JSON.stringify(summary()));
    assert(largest <= maxSnapshotBytes);
    return;
  }
  if (action === "rehearse") {
    const { records } = await question(
      "rehearse",
      selected.map((id) => ({ id }))
    );
    assert.equal(records.length, selected.length);
    console.log(
      "Verified private read-only transfer rehearsal",
      records.length,
      "files",
      records.reduce((s, x) => s + x.rows, 0),
      "rows"
    );
    return;
  }
  assert(worker && selected.length > 0);
  if (action === "first") assert.equal(done, 0);
  if (action === "pilot") assert(done >= 1);
  if (action === "expand") assert(done >= 25);
  if (action === "remaining") assert(done >= 425);
  if (refresh) assert(done >= 9100 && ids.length <= limits.refresh);
  const pending = [];
  // Allow time to release any unpublished placements and remove private access.
  const deadline = Date.now() + 290 * 60 * 1000;
  const pilot = cohort && done === cohort.baseline && !refresh;
  for (const group of batches(selected, refresh ? undefined : initial.sizes, pilot, allChurches ? 25 : 100)) {
    if (Date.now() >= deadline) break;
    const items = await stage(group);
    if (!items.length) continue;
    phase = "public-before";
    const samples = new Map();
    for (const size of [1, 2, 3, 8, 11]) {
      const sample = items.find((item) => item.id.length === size);
      if (sample) samples.set(sample.id, await publicSample(sample.id));
    }
    if (pending.length && (pending[0].ready <= Date.now() || pending.length >= 3)) await finish(pending.shift());
    for (const { id } of items) paused.set(id, { id });
    await question(
      "pause",
      items.map(({ id }) => ({ id }))
    );
    pending.push({ items, samples, ready: Date.now() + 95000 });
    // Active customers can see 503 during the drain. Never overlap their
    // pauses with staging or publishing another batch.
    if (allChurches || (pilot && count === 0)) await finish(pending.shift());
  }
  for (const batch of pending) await finish(batch);
  const final = await question("plan");
  assert(final.done === done + count && count + held.size === selected.length);
  if (held.size) console.log("Total held on MySQL for review", held.size, JSON.stringify(summary()));
  console.log("Verified transfer complete", count, "files", rows, "rows");
}
try {
  await main();
} catch (error) {
  console.error(
    "Transfer stopped during",
    phase,
    error.name,
    error.$metadata?.httpStatusCode || "",
    error.code || "",
    error.stack?.match(/run.mjs:(\d+)/)?.[1],
    error.status || "",
    error.stderr
      ?.toString()
      .match(
        /Private installation stopped [a-zA-Z0-9_]+ (?:\d+|undefined)(?: [a-zA-Z0-9_.]+ \d+)?|Permission denied|password is required|not allowed to execute|Host key verification failed|Connection timed out|Connection closed|Cannot find module|command not found|SyntaxError|TypeError|EACCES|EPERM|ENOENT|ECONNRESET|\[stdin\]:\d+/
      )?.[0] || ""
  );
  process.exitCode = 1;
} finally {
  const ids = [...paused.values()];
  for (let i = 0; i < ids.length; i += 100) {
    try {
      const r = await question("cancel", ids.slice(i, i + 100));
      console.log("Released unpublished placements", r.released);
    } catch {
      console.error("Inspect paused placements immediately");
      process.exitCode = 1;
    }
  }
}
