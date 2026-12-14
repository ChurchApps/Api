const childProcess = require("node:child_process");
const { createHash, randomUUID } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const pilot = process.env.STORE_SINGLE_PILOT;
const ironwood = pilot === "Hchi650pfrH";
const prefix = pilot === "2ZSd14aDYE4" ? "staging/pilot/churches/" : "churches/";
const receiptPath = (file) => path.join(path.dirname(file), "." + path.basename(file) + ".s3-uploaded");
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
  if (!ironwood) return prefix + church + "/" + name;
  const parts = /^(\d{8}T\d{6}\.\d{3}Z)-(?:iron-(?:import|backup|freeze)|periodic|pre-restore|pre-upgrade|drill)-([a-f0-9-]{36})\.sqlite$/.exec(name);
  if (!parts || church !== pilot) throw Error("Invalid production snapshot");
  return "production/churches/" + church + "/" + parts[1] + "-" + parts[2] + "/" + church + ".sqlite";
}

function retryKey(key, uuid) {
  const suffix = ironwood ? "/" + pilot + ".sqlite" : ".sqlite";
  return key.slice(0, -suffix.length) + "-retry-" + uuid + suffix;
}

function receipt(file, bucket, key) {
  try {
    const saved = JSON.parse(fs.readFileSync(receiptPath(file), "utf8"));
    if (saved?.bucket !== bucket || saved.originalKey !== key || !/^[a-f0-9]{64}$/.test(saved.sha256)) return;
    if (saved.key === key) return saved;
    const retry = typeof saved.key === "string" && /-retry-([a-f0-9-]{36})/.exec(saved.key);
    if (retry && saved.key === retryKey(key, retry[1])) return saved;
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
    if (err.code !== "S3_PRECONDITION_FAILED") throw err;
    // A previous PutObject may have completed before its receipt could be persisted.
    // A fresh key lets this write-only role confirm an upload without replacing the original.
    key = retryKey(originalKey, randomUUID());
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

module.exports = { upload, uploaded, receiptPath };
