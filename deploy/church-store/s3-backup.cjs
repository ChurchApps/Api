const childProcess = require("node:child_process");
const { createHash, randomUUID } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { pipeline } = require("node:stream/promises");
const { createGzip, createGunzip } = require("node:zlib");

const pilot = process.env.STORE_SINGLE_PILOT;
const ironwood = pilot === "Hchi650pfrH";
const productionKeys = ironwood || process.env.STORE_CANONICAL_CREATE === "true";
const prefix = pilot === "2ZSd14aDYE4" ? "staging/pilot/churches/" : "churches/";
const receiptPath = (file) => path.join(path.dirname(file), "." + path.basename(file) + ".s3-uploaded");
const rollingReceiptPath = (dir) => path.join(dir, ".rolling.json");
const shaPattern = /^[a-f0-9]{64}$/;
const pending = new Map();
const awsEnvironment = {
  PATH: "/usr/bin:/bin",
  LANG: "C.UTF-8",
  AWS_CONFIG_FILE: "/dev/null",
  AWS_SHARED_CREDENTIALS_FILE: "/dev/null",
  AWS_EC2_METADATA_V1_DISABLED: "true",
  AWS_IGNORE_CONFIGURED_ENDPOINT_URLS: "true",
};

function snapshotKey(church, name) {
  if (!productionKeys) return prefix + church + "/" + name;
  const parts = /^(\d{8}T\d{6}\.\d{3}Z)-(?:iron-(?:import|backup|freeze)|periodic|pre-restore|pre-upgrade|drill)-([a-f0-9-]{36})\.sqlite$/.exec(name);
  if (!parts || (ironwood && church !== pilot)) throw Error("Invalid production snapshot");
  return "production/churches/" + church + "/" + parts[1] + "-" + parts[2] + "/" + church + ".sqlite";
}

function retryKey(key, uuid) {
  const suffix = productionKeys ? key.slice(key.lastIndexOf("/")) : ".sqlite";
  return key.slice(0, -suffix.length) + "-retry-" + uuid + suffix;
}

function receipt(file, bucket, key) {
  try {
    const saved = JSON.parse(fs.readFileSync(receiptPath(file), "utf8"));
    if (saved?.bucket !== bucket || saved.originalKey !== key || !shaPattern.test(saved.sha256)) return;
    if (saved.key === key) return saved;
    const retry = typeof saved.key === "string" && /-retry-([a-f0-9-]{36})/.exec(saved.key);
    if (retry && saved.key === retryKey(key, retry[1])) return saved;
  } catch (err) {
    if (err.code !== "ENOENT" && !(err instanceof SyntaxError)) throw err;
  }
}

async function request(file, key, bucket, checksum, appendOnly, archive = false) {
  const args = [
    "s3api",
    "put-object",
    "--region=us-east-2",
    "--bucket",
    bucket,
    "--key",
    key,
    "--body",
    file,
    // Stable keys are pinned by each worker's IAM policy. Serve the gzip file as
    // a download without automatic HTTP decompression before checksum validation.
    ...(appendOnly
      ? ["--if-none-match=*"]
      : archive ? ["--content-type=application/octet-stream"] : ["--content-type=application/gzip", "--content-disposition=attachment; filename=" + path.basename(key) + ".gz"]),
    "--checksum-algorithm=SHA256",
    "--checksum-sha256",
    checksum,
    "--server-side-encryption=AES256",
    "--cli-connect-timeout=10",
    "--cli-read-timeout=60",
    "--no-cli-pager",
    "--output=json",
  ];
  const stdout = await new Promise((resolve, reject) => {
    childProcess.execFile("/usr/bin/aws", args, { timeout: 120000, env: awsEnvironment }, (err, output) => {
      if (!err) return resolve(output);
      if (/\(PreconditionFailed\)/.test(err.message)) {
        return reject(Object.assign(Error("S3 snapshot key already exists"), { code: "S3_PRECONDITION_FAILED" }));
      }
      const code = /An error occurred \(([A-Za-z0-9]+)\)/.exec(err.message)?.[1];
      reject(Error("S3 snapshot upload failed" + (code ? " (" + code + ")" : "")));
    });
  });
  let result;
  try {
    result = JSON.parse(stdout);
  } catch {
    throw Error("S3 returned an invalid snapshot receipt");
  }
  if (result?.ChecksumSHA256 !== checksum) throw Error("S3 did not confirm the snapshot checksum");
}

async function snapshotDigest(file) {
  const hash = createHash("sha256");
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

function writeReceipt(file, data) {
  const temp = file + "." + randomUUID();
  try {
    fs.writeFileSync(temp, JSON.stringify(data), {
      mode: 0o600,
      flag: "wx",
      flush: true,
    });
    fs.renameSync(temp, file);
    const dir = fs.openSync(path.dirname(file), "r");
    try {
      fs.fsyncSync(dir);
    } finally {
      fs.closeSync(dir);
    }
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

async function put(file, originalKey, bucket) {
  const sha256 = await snapshotDigest(file);
  const checksum = Buffer.from(sha256, "hex").toString("base64");
  let key = originalKey;
  try {
    await request(file, key, bucket, checksum, true);
  } catch (err) {
    if (err.code !== "S3_PRECONDITION_FAILED") throw err;
    // A previous PutObject may have completed before its receipt could be persisted.
    // A fresh key lets this write-only role confirm an upload without replacing the original.
    key = retryKey(originalKey, randomUUID());
    await request(file, key, bucket, checksum, true);
  }

  writeReceipt(receiptPath(file), { bucket, key, originalKey, sha256 });
  return { key, sha256 };
}

async function upload(file, church) {
  const bucket = process.env.STORE_S3_BUCKET;
  if (!bucket) throw Error("STORE_S3_BUCKET is not configured");
  const name = path.basename(file);
  if (
    !path.isAbsolute(file) ||
    typeof church !== "string" ||
    !/^(?:[1-9][0-9]{0,2}|[a-zA-Z0-9_-]{8}(?:[a-zA-Z0-9_-]{3})?)$/.test(church) ||
    (ironwood && church !== pilot) ||
    !/^[\w.-]+\.sqlite$/.test(name)
  )
    throw Error("Invalid church snapshot path");
  if (!fs.lstatSync(file).isFile()) throw Error("Church snapshot must be a regular file");
  const key = snapshotKey(church, name);
  const saved = receipt(file, bucket, key);
  if (saved) return { key: saved.key, sha256: saved.sha256 };

  const pendingKey = JSON.stringify([bucket, key, file]);
  if (!pending.has(pendingKey)) {
    pending.set(
      pendingKey,
      put(file, key, bucket).finally(() => pending.delete(pendingKey)),
    );
  }
  return pending.get(pendingKey);
}

function uploaded(file) {
  const bucket = process.env.STORE_S3_BUCKET;
  const church = path.basename(path.dirname(file));
  if (ironwood && church !== pilot) return false;
  const key = snapshotKey(church, path.basename(file));
  return Boolean(bucket && receipt(file, bucket, key));
}

function rollingDestination() {
  const bucket = process.env.STORE_ROLLING_BUCKET;
  if (!bucket) return;
  if (bucket === process.env.STORE_S3_BUCKET) throw Error("STORE_ROLLING_BUCKET must be separate from STORE_S3_BUCKET");
  const stage = process.env.STORE_BACKUP_STAGE;
  if (stage !== "production" && stage !== "demo") throw Error("Invalid STORE_BACKUP_STAGE");
  return { bucket, stage };
}

function rollingReceipt(dir, destination) {
  let saved;
  try {
    saved = JSON.parse(fs.readFileSync(rollingReceiptPath(dir), "utf8"));
  } catch (err) {
    if (err.code !== "ENOENT" && !(err instanceof SyntaxError)) throw err;
  }
  if (saved?.bucket !== destination.bucket || saved.stage !== destination.stage) return { ...destination };

  // Receipts written before the two-week slot existed have no biweekly record.
  for (const slot of ["current", "weekly", "biweekly"]) {
    const record = saved[slot];
    if (
      typeof record?.sha256 !== "string" ||
      !shaPattern.test(record.sha256) ||
      typeof record.uploadedAt !== "string" ||
      !Number.isFinite(Date.parse(record.uploadedAt))
    )
      delete saved[slot];
  }
  return saved;
}

function rollingKey(destination, slot, church) {
  return destination.stage + "/" + (slot === "current" ? "churches" : slot) + "/" + church + ".sqlite";
}

const sameUpload = (a, b) => a?.sha256 === b?.sha256 && a?.uploadedAt === b?.uploadedAt;

async function rotationRequest(operation, bucket, key, extra) {
  const args = ["s3api", operation, "--region=us-east-2", "--bucket", bucket, "--key", key, ...extra,
    "--cli-connect-timeout=10", "--cli-read-timeout=60", "--no-cli-pager", "--output=json"];
  const stdout = await new Promise((resolve, reject) => {
    childProcess.execFile("/usr/bin/aws", args, { timeout: 120000, env: awsEnvironment }, (err, output) => {
      if (!err) return resolve(output);
      const code = /An error occurred \(([A-Za-z0-9]+)\)/.exec(err.message)?.[1];
      reject(Error("Two-week copy failed at " + operation + (code ? " (" + code + ")" : "")));
    });
  });
  try {
    return JSON.parse(stdout);
  } catch {
    throw Error("S3 returned an invalid two-week copy receipt");
  }
}

// Keep the weekly object that is about to be replaced as the two-week copy.
// uploadRolling durably drops the weekly receipt before it overwrites that key,
// so a weekly receipt proves S3 still holds the old bytes. Without one there is
// nothing to move: either no weekly copy exists yet or an earlier attempt
// already moved it and was interrupted while uploading the replacement.
async function rotateWeekly(church, destination, receiptDir) {
  const saved = rollingReceipt(receiptDir, destination);
  if (!saved.weekly || sameUpload(saved.weekly, saved.biweekly)) return;
  const source = rollingKey(destination, "weekly", church);
  const { bucket } = destination;
  const original = await rotationRequest("head-object", bucket, source, ["--checksum-mode=ENABLED"]);
  if (!original?.ETag || !original.ChecksumSHA256) throw Error("Weekly backup has no checksum to confirm");
  // The ETag pins the generation. A late or retried copy can never pick up the
  // replacement. Default directives keep the content type and disposition.
  const copy = await rotationRequest("copy-object", bucket, rollingKey(destination, "biweekly", church), [
    "--copy-source", bucket + "/" + source,
    "--copy-source-if-match", original.ETag,
    "--metadata-directive=COPY",
    "--checksum-algorithm=SHA256",
    "--server-side-encryption=AES256",
  ]);
  if (copy?.CopyObjectResult?.ChecksumSHA256 !== original.ChecksumSHA256)
    throw Error("S3 did not confirm the two-week copy checksum");
  writeReceipt(rollingReceiptPath(receiptDir), { ...saved, biweekly: saved.weekly });
}

async function uploadRolling(file, church, destination, slot, sha256, receiptDir = path.dirname(file)) {
  const pilot = process.env.STORE_SINGLE_PILOT;
  const dir = path.dirname(file);
  if (
    !path.isAbsolute(file) ||
    typeof church !== "string" ||
    !/^(?:[1-9][0-9]{0,2}|[a-zA-Z0-9_-]{8}(?:[a-zA-Z0-9_-]{3})?)$/.test(church) ||
    path.basename(dir) !== church ||
    (pilot && church !== pilot) ||
    !["current", "weekly"].includes(slot) ||
    typeof sha256 !== "string" ||
    !shaPattern.test(sha256) ||
    !fs.lstatSync(file).isFile()
  )
    throw Error("Invalid rolling church snapshot");

  // Prepared snapshots are private until generation and S3 are confirmed.
  // Accept a separate receipt only for this church under the same backup root.
  if (receiptDir !== dir && (path.basename(receiptDir) !== church ||
      path.dirname(path.dirname(dir)) !== path.dirname(receiptDir) ||
      !/^\.prepare-[a-zA-Z0-9]{6}$/.test(path.basename(path.dirname(dir)))))
    throw Error("Invalid rolling receipt directory");
  const receiptFile = rollingReceiptPath(receiptDir);
  const saved = rollingReceipt(receiptDir, destination);
  if (slot === "weekly" && saved.weekly && !sameUpload(saved.weekly, saved.biweekly))
    throw Error("Weekly backup has not been moved to the two-week slot");
  // A lost response or failed receipt write can leave the stable key replaced.
  // Invalidate its previous checksum durably before attempting the overwrite.
  if (saved[slot]) {
    delete saved[slot];
    writeReceipt(receiptFile, saved);
  }
  const key = rollingKey(destination, slot, church);
  // Deduplicate by SQLite contents. S3 checks the exact compressed bytes.
  const compressed = path.join(dir, "." + randomUUID() + ".gz");
  try {
    await pipeline(
      fs.createReadStream(file),
      createGzip(),
      fs.createWriteStream(compressed, { flags: "wx", mode: 0o600 }),
    );
    const checksum = Buffer.from(await snapshotDigest(compressed), "hex").toString("base64");
    await request(compressed, key, destination.bucket, checksum, false);
  } finally {
    fs.rmSync(compressed, { force: true });
  }
  writeReceipt(receiptFile, { ...saved, [slot]: { sha256, uploadedAt: new Date(Date.now()).toISOString() } });
}

// Rolling backups are always gzip. Operational snapshots use separate keys
// and travel directly between SQLite workers and transfer tools.
async function unpackRolling(file, bytes, checksum) {
  if (createHash("sha256").update(bytes).digest("base64") !== checksum) throw Error("Rolling backup checksum mismatch");
  const temp = file + "." + randomUUID();
  try {
    await pipeline([bytes], createGunzip(), fs.createWriteStream(temp, { flags: "wx", mode: 0o600 }));
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

module.exports = { upload, uploaded, receiptPath, rollingDestination, rollingReceipt, snapshotDigest, rotateWeekly, uploadRolling, unpackRolling };

// Cold copies have their own prefix. Worker IAM can read this prefix only,
// never the normal rolling or operational recovery points.
function archiveLocation(church) {
  const dest = rollingDestination();
  if (!dest || process.env.STORE_SINGLE_PILOT || !/^(?:[1-9][0-9]{0,2}|[A-Za-z0-9_-]{8}(?:[A-Za-z0-9_-]{3})?)$/.test(church))
    throw Error("Invalid archive destination");
  return { bucket: dest.bucket, key: dest.stage + "/archive/" + church + ".sqlite" };
}

async function putArchive(file, church) {
  const { bucket, key } = archiveLocation(church);
  const digest = await snapshotDigest(file);
  await request(file, key, bucket, Buffer.from(digest, "hex").toString("base64"), false, true);
  return digest;
}

async function fetchArchive(file, church, digest) {
  const { bucket, key } = archiveLocation(church);
  if (!shaPattern.test(digest) || fs.existsSync(file)) throw Error("Invalid archive download");
  const args = ["s3api", "get-object", "--region=us-east-2", "--bucket", bucket, "--key", key,
    "--checksum-mode=ENABLED", "--cli-connect-timeout=5", "--cli-read-timeout=30", "--no-cli-pager", "--output=json", file];
  try {
    const receipt = await new Promise((resolve, reject) => {
      childProcess.execFile("/usr/bin/aws", args, { timeout: 45000, env: awsEnvironment }, (err, output) => {
        if (err) reject(Error("Archive download failed"));
        else resolve(output);
      });
    });
    if (JSON.parse(receipt).ChecksumSHA256 !== Buffer.from(digest, "hex").toString("base64") ||
        !fs.lstatSync(file).isFile() || await snapshotDigest(file) !== digest) throw Error("Invalid archive checksum");
    fs.chmodSync(file, 0o600);
  } catch (error) {
    fs.rmSync(file, { force: true });
    throw error;
  }
}
Object.assign(module.exports, { putArchive, fetchArchive, writeReceipt });
