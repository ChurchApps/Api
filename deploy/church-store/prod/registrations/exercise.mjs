// The API gets synthetic identities, a loopback-only directory and no AWS credentials.
// The parent can create exactly one new file. No message can select an existing tenant.
import assert from "node:assert/strict";
import { execFileSync, fork } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempDisposableSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";
import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import lifecycle from "../../lifecycle.cjs";
import { unpackRolling } from "../../s3-backup.cjs";

const region = "us-east-2";
assert(
  process.env.GITHUB_ACTIONS === "true" &&
    process.env.GITHUB_REF === "refs/heads/main" &&
    process.env.GITHUB_REPOSITORY === "ChurchApps/Api" &&
    process.env.AWS_REGION === region,
);
const config = JSON.parse(
  execFileSync(
    "aws",
    [
      "lambda",
      "get-function-configuration",
      "--function-name",
      "api-Prod-web",
      "--query",
      "Environment.Variables.JWT_SECRET",
      "--output",
      "json",
    ],
    { encoding: "utf8" },
  ),
);
assert(typeof config === "string" && config);
const key = createHmac("sha256", config).update("api-Prod-church-store/v1").digest("hex");
const lambda = new LambdaClient({ region, maxAttempts: 1 });
const s3 = new S3Client({ region });
const dir = mkdtempDisposableSync(join(process.env.RUNNER_TEMP, "registration-"));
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
  STORE_DIR: dir.path,
};
for (const module of ["membership", "attendance", "content", "giving", "doing", "messaging"])
  env[module.toUpperCase() + "_CONNECTION_STRING"] =
    "mysql://root:scratch@127.0.0.1:13306/" + module + "_sqvalprodprep";
env.CONNECTION_STRING = env.DOING_MEMBERSHIP_CONNECTION_STRING = env.MEMBERSHIP_CONNECTION_STRING;
let church;
async function relay(input) {
  if (input.op === "create") {
    assert(!church && /^[A-Za-z0-9_-]{11}$/.test(input.church));
    assert(!/^(Hchi650pfrH|2ZSd14aDYE4|CHU00000001)$/i.test(input.church));
    assert.deepEqual(Object.keys(input).sort(), ["church", "op"]);
  } else {
    assert(church && church === input.church);
    assert(["begin", "query", "commit", "rollback"].includes(input.op));
  }
  const body = JSON.stringify({ input, until: Date.now() + 25000 });
  const mac = createHmac("sha256", key).update(body).digest("hex");
  const result = await lambda.send(
    new InvokeCommand({ FunctionName: "api-Prod-church-store:1", Payload: Buffer.from(JSON.stringify({ body, mac })) }),
    { abortSignal: AbortSignal.timeout(12000) },
  );
  assert(!result.FunctionError && result.StatusCode === 200);
  const answer = JSON.parse(Buffer.from(result.Payload).toString());
  assert(answer.ok && answer.church === input.church);
  if (input.op === "create") {
    church = input.church;
    console.log("Created isolated synthetic file", church);
  }
  return answer;
}
async function verifyBackup(slot) {
  const Key = "production/" + slot + "/" + church + ".sqlite";
  for (let i = 0; i < 66; i++) {
    const obj = await s3
      .send(
        new GetObjectCommand({
          Bucket: "api-prod-church-rolling-428019619026-us-east-2",
          Key,
          ChecksumMode: "ENABLED",
        }),
      )
      .catch((err) => {
        if (err.name !== "NoSuchKey") throw err;
      });
    if (obj) {
      const bytes = await obj.Body.transformToByteArray();
      assert(obj.ServerSideEncryption === "AES256" && !obj.VersionId);
      const file = join(dir.path, slot + ".sqlite");
      await unpackRolling(file, bytes, obj.ChecksumSHA256);
      const db = new DatabaseSync(file, { readOnly: true });
      try {
        assert.equal(db.prepare("PRAGMA page_size").get().page_size, 2048);
        const meta = lifecycle.verify(db, church);
        assert(!meta.legacy && [2, 3].includes(meta.version) && meta.layout.length === 134);
        const ready = ["membership_people", "membership_roleMembers", "attendance_services"].every((name) =>
          db.prepare("SELECT 1 FROM " + name + " WHERE churchId=? LIMIT 1").get(church),
        );
        if (ready || slot === "weekly") {
          console.log("Verified synthetic", slot, "backup, schema, encryption and checksum");
          return;
        }
      } finally {
        db.close();
      }
    }
    await sleep(15000);
  }
  throw Error("No verified recovery point within one backup interval");
}
try {
  const child = fork("deploy/church-store/prod/canary.mjs", ["--registrations"], {
    env,
    execArgv: ["--import", "tsx"],
    timeout: 300000,
  });
  let failed = false;
  child.on("message", async ({ id, input }) => {
    try {
      assert(!failed);
      const answer = await relay(input);
      if (child.connected) child.send({ id, answer });
    } catch (error) {
      console.error("Synthetic relay failed", input.op, error.name, error.$metadata?.httpStatusCode);
      failed = true;
      if (child.connected) child.send({ id });
    }
  });
  const [code] = await once(child, "exit");
  assert(code === 0 && church && !failed);
  console.log("Verified new registration through the production relay. Waiting for the regular S3 sweep.");
  await Promise.all(["churches", "weekly"].map(verifyBackup));
} finally {
  dir.remove();
}
