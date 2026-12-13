const childProcess = require("node:child_process");
const { createHash, randomUUID } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const receiptPath = (file) => path.join(path.dirname(file), "." + path.basename(file) + ".s3-uploaded");
const pending = new Map();

function receipt(file, bucket, key) {
  try {
    const saved = JSON.parse(fs.readFileSync(receiptPath(file), "utf8"));
    if (saved?.bucket === bucket && saved.originalKey === key && /^[a-f0-9]{64}$/.test(saved.sha256)) return saved;
  } catch (err) {
    if (err.code !== "ENOENT" && !(err instanceof SyntaxError)) throw err;
  }
}

async function request(file, key, bucket, checksum) {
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
    "--if-none-match=*",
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
    childProcess.execFile("/usr/bin/aws", args, { timeout: 120000 }, (err, output) => {
      if (err) reject(err);
      else resolve(output);
    });
  });
  if (JSON.parse(stdout).ChecksumSHA256 !== checksum) throw Error("S3 did not confirm the snapshot checksum");
}

async function put(file, originalKey, bucket) {
  const hash = createHash("sha256");
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  const digest = hash.digest();
  const checksum = digest.toString("base64");
  const sha256 = digest.toString("hex");
  let key = originalKey;
  try {
    await request(file, key, bucket, checksum);
  } catch (err) {
    if (!/\(PreconditionFailed\)/.test(err.message)) throw err;
    // A previous PutObject may have completed before its receipt could be persisted.
    // A fresh key lets this write-only role confirm an upload without replacing the original.
    key = originalKey.slice(0, -".sqlite".length) + "-retry-" + randomUUID() + ".sqlite";
    await request(file, key, bucket, checksum);
  }

  const temp = receiptPath(file) + "." + randomUUID();
  try {
    fs.writeFileSync(temp, JSON.stringify({ bucket, key, originalKey, sha256 }), {
      mode: 0o600,
      flag: "wx",
      flush: true,
    });
    fs.renameSync(temp, receiptPath(file));
    const dir = fs.openSync(path.dirname(file), "r");
    try {
      fs.fsyncSync(dir);
    } finally {
      fs.closeSync(dir);
    }
  } finally {
    fs.rmSync(temp, { force: true });
  }
  return { key, sha256 };
}

async function upload(file, church) {
  const bucket = process.env.STORE_S3_BUCKET;
  if (!bucket) throw Error("STORE_S3_BUCKET is not configured");
  const name = path.basename(file);
  if (
    !path.isAbsolute(file) ||
    typeof church !== "string" ||
    !/^[a-zA-Z0-9_-]{11}$/.test(church) ||
    !/^[\w.-]+\.sqlite$/.test(name)
  )
    throw Error("Invalid church snapshot path");
  if (!fs.lstatSync(file).isFile()) throw Error("Church snapshot must be a regular file");
  const key = "churches/" + church + "/" + name;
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
  const key = "churches/" + path.basename(path.dirname(file)) + "/" + path.basename(file);
  return Boolean(bucket && receipt(file, bucket, key));
}

module.exports = { upload, uploaded, receiptPath };
