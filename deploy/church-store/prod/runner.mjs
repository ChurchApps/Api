// The parent holds short-lived canary keys. The API child has no AWS configuration.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { once } from "node:events";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { execFileSync, fork } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";
import lifecycle from "../lifecycle.cjs";
import { SignatureV4 } from "@smithy/signature-v4";
import { Sha256 } from "@aws-crypto/sha256-js";
import { S3Client, GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
const [task, dir, Bucket, token, worker, instance] = process.argv.slice(2);
const region = "us-east-2";
assert(
  process.env.GITHUB_REF === "refs/heads/main" &&
    process.env.GITHUB_REPOSITORY === "ChurchApps/Api" &&
    process.env.AWS_REGION === region,
);
assert(/^api-prod-church-storage-bucket-[a-z0-9]+$/.test(Bucket) && /^[a-f0-9]{32}$/.test(token));
const key = (name) => "staging/" + token + "/" + name;
const s3 = new S3Client({ region, requestChecksumCalculation: "WHEN_REQUIRED" });
const fn = "church-store-canary-" + token;
const read = (file) => readFileSync(join(dir, file), "utf8");
const save = (file, content) => writeFileSync(join(dir, file), content, { flag: "wx", mode: 0o600 });
async function setup() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  save("sign.key", privateKey.export({ type: "pkcs8", format: "pem" }));
  save("verify", Buffer.from(publicKey.export({ type: "spki", format: "pem" })).toString("base64"));
  const put = async (name) => {
    const url = await getSignedUrl(
      s3,
      new PutObjectCommand({ Bucket, Key: key(name), IfNoneMatch: "*", ServerSideEncryption: "AES256" }),
      { expiresIn: 1500 },
    );
    const signed = new URL(url).searchParams.get("X-Amz-SignedHeaders").split(";");
    assert(signed.includes("if-none-match") && signed.includes("x-amz-server-side-encryption"));
    return url;
  };
  const backups = [];
  for (let i = 0; i < 12; i++) backups.push({ file: await put(i + ".sqlite"), receipt: await put(i + ".sha256") });
  save("uploads.json", JSON.stringify({ ready: await put("ready"), backups }));
  save("url", await getSignedUrl(s3, new GetObjectCommand({ Bucket, Key: key("bundle.tgz") }), { expiresIn: 900 }));
}
async function get(name) {
  const until = Date.now() + 120000;
  while (Date.now() < until) {
    try {
      const result = await s3.send(new GetObjectCommand({ Bucket, Key: key(name) }));
      assert(result.VersionId && result.ServerSideEncryption === "AES256");
      return Buffer.from(await result.Body.transformToByteArray());
    } catch (e) {
      if (e.name !== "NoSuchKey") throw e;
    }
    await delay(2000);
  }
  throw Error("Missing object");
}
let phase = "setup";
async function exercise() {
  assert(/^i-[a-f0-9]+$/.test(instance));
  phase = "worker startup";
  const credentials = { server: (await get("ready")).toString(), key: read("client.key"), client: read("client.pem") };
  const signer = new SignatureV4({ service: "lambda", region, credentials: s3.config.credentials, sha256: Sha256 });
  const host = "lambda.us-east-2.amazonaws.com";
  const path = "/2015-03-31/functions/" + fn + "/invocations";
  const secret = read("sign.key");
  async function invoke(input, invalid = false) {
    const data = JSON.stringify({
      worker,
      credentials,
      until: Date.now() + 30000,
      input,
      nonce: randomBytes(16).toString("hex"),
    });
    const signature = sign(null, Buffer.from(data), secret).toString("base64");
    const body = JSON.stringify({ body: invalid ? data + " " : data, signature });
    const req = await signer.sign({
      method: "POST",
      protocol: "https:",
      hostname: host,
      path,
      query: { Qualifier: "1" },
      headers: { host, "content-type": "application/json" },
      body,
    });
    const res = await fetch("https://" + host + path + "?Qualifier=1", {
      method: "POST",
      headers: req.headers,
      body,
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    });
    assert(res.ok && !res.headers.get("x-amz-function-error") && res.headers.get("x-amz-executed-version") === "1");
    return res.json();
  }
  phase = "relay isolation";
  assert((await invoke({ op: "health" }, true)).code === "CANARY_REJECTED");
  const health = await invoke({ op: "health" });
  assert(health.ok && health.mtls && health.release === process.env.GITHUB_SHA);
  console.log("Verified signed Lambda calls over mutual TLS and rejection of tampered requests");
  const env = {
    PATH: process.env.PATH,
    ENVIRONMENT: "dev",
    AWS_EC2_METADATA_DISABLED: "true",
    EMAIL_ON_REGISTRATION: "false",
    SOCKET_PORT: "0",
    GOCURRICULUM_CLIENT_SECRET: "dev",
    GOCURRICULUM_FEEDS: "[]",
    GOOGLE_DRIVE_CLIENT_SECRET: "dev",
    ONEDRIVE_CLIENT_SECRET: "dev",
    JWT_SECRET: randomBytes(32).toString("hex"),
    ENCRYPTION_KEY: randomBytes(16).toString("hex"),
    STORE_DIR: dir,
  };
  for (const name of ["membership", "attendance", "content", "messaging", "doing", "giving"]) {
    env[name.toUpperCase() + "_CONNECTION_STRING"] = "mysql://root:scratch@127.0.0.1:13306/" + name + "_sqvalprodprep";
  }
  env.CONNECTION_STRING = env.DOING_MEMBERSHIP_CONNECTION_STRING = env.MEMBERSHIP_CONNECTION_STRING;
  let church,
    index = 0,
    restored = 0,
    retired = false;
  async function handle(input) {
    assert(!retired);
    if (input.op === "create") {
      assert(!church && /^[a-zA-Z0-9_-]{11}$/.test(input.church) && input.church !== "CHU00000001");
      church = input.church;
    }
    assert(church && church === input.church);
    if (input.op === "waitForBackup") {
      assert(input.number === restored + 1 && input.number <= 2);
      phase = "periodic snapshot " + input.number;
      while (index < 12) {
        const n = index++;
        const digest = (await get(n + ".sha256")).toString();
        const contents = await get(n + ".sqlite");
        assert.equal(createHash("sha256").update(contents).digest("hex"), digest);
        const file = n + ".sqlite";
        save(file, contents);
        const db = new DatabaseSync(join(dir, file), { readOnly: true });
        try {
          const meta = lifecycle.verify(db, church);
          assert(
            !meta.legacy && meta.version === health.schemaVersion && meta.version <= lifecycle.schemaMigrations.length,
          );
          assert.equal(db.prepare("SELECT church FROM manifest").get().church, church);
          const count = db
            .prepare(
              "SELECT COUNT(*) AS n FROM " +
                lifecycle.physical("attendance", "services", meta.physicalVersion) +
                " WHERE churchId=? AND name LIKE ?",
            )
            .get(church, input.name + "%").n;
          if (count === input.number) {
            restored++;
            console.log(
              "Verified scheduled S3 snapshot",
              restored,
              "including checksum, migration history and tenant identity",
            );
            return { path: join(dir, file) };
          }
        } finally {
          db.close();
        }
      }
      throw Error("Backup limit reached");
    }
    if (input.op === "retire") {
      phase = "worker shutdown";
      assert(restored === 2);
      retired = true;
      const aws = (...args) =>
        execFileSync("aws", ["ec2", ...args], { stdio: ["ignore", "pipe", "inherit"], encoding: "utf8" }).trim();
      assert.equal(
        aws(
          "describe-instances",
          "--instance-ids",
          instance,
          "--filters",
          "Name=client-token,Values=" + token,
          "Name=tag:Canary,Values=" + token,
          "--query",
          "Reservations[].Instances[].InstanceId",
          "--output",
          "text",
        ),
        instance,
      );
      aws("stop-instances", "--instance-ids", instance);
      aws("wait", "instance-stopped", "--instance-ids", instance);
      phase = "rollback";
      return { stopped: true };
    }
    phase = "request " + input.op;
    return invoke(input);
  }
  phase = "API startup";
  const app = fork("deploy/church-store/prod/canary.mjs", [], { env, execArgv: ["--import", "tsx"], timeout: 540000 });
  let failed = false;
  app.on("message", async ({ id, input }) => {
    try {
      const answer = await handle(input);
      if (app.connected) app.send({ id, answer });
    } catch {
      failed = true;
      if (app.connected) app.send({ id });
    }
  });
  const [status] = await once(app, "exit");
  assert(status === 0 && retired && !failed);
}
try {
  if (task === "setup") await setup();
  else {
    assert.equal(task, "exercise");
    await exercise();
  }
} catch {
  console.error("Private canary stopped during " + phase);
  process.exitCode = 1;
}
