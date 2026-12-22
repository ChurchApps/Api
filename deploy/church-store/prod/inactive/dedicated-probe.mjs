// No keys or response bodies leave the short-lived process.
import { LambdaClient, GetFunctionConfigurationCommand, InvokeCommand } from "@aws-sdk/client-lambda";
import { S3Client, HeadObjectCommand } from "@aws-sdk/client-s3";
import assert from "node:assert/strict";
import { storageEnvelope, storageRelay } from "../../../../src/shared/infrastructure/demo/storageSigning.ts";
async function inspect() {
  const [church, Bucket, release] = process.argv.slice(2);
  assert(["Hchi650pfrH", "2ZSd14aDYE4"].includes(church));
  const kind = church === "Hchi650pfrH" ? "ironwood-store" : "church-pilot";
  const lambda = new LambdaClient({ maxAttempts: 1 });
  const env = (await lambda.send(new GetFunctionConfigurationCommand({ FunctionName: "api-Prod-web" }))).Environment
    .Variables;
  const query = async (input) => {
    const result = await lambda.send(
      new InvokeCommand({
        FunctionName: storageRelay(kind, ":1", env),
        Payload: Buffer.from(JSON.stringify(storageEnvelope(kind, input, env))),
      }),
    );
    assert(!result.FunctionError);
    return JSON.parse(Buffer.from(result.Payload));
  };
  const health = await query({ op: "health", church });
  assert(health.ok && health.mtls && health.rollingBackups && health.engine === "sqlite");
  if (release) assert(health.release === release && health.schemaVersion >= 3 && health.indexPhase === "all");
  assert((await query({ op: "health", church: "CHU00000001" })).code === "PILOT_REJECTED");
  const result = await query({
    op: "query",
    church,
    module: "membership",
    sql: "SELECT count(*) AS n FROM people WHERE churchId=?",
    args: [church],
  });
  assert(result.ok && Number.isSafeInteger(result.rows[0].n));
  const s3 = new S3Client();
  for (const slot of ["churches", "weekly", "biweekly"]) {
    const obj = await s3
      .send(new HeadObjectCommand({ Bucket, Key: "production/" + slot + "/" + church + ".sqlite", ChecksumMode: "ENABLED" }))
      .catch((error) => {
        // The two-week copy first appears at the next weekly rotation.
        if (slot !== "biweekly" || error.name !== "NotFound") throw error;
      });
    if (!obj) {
      console.log("No two-week copy yet");
      continue;
    }
    assert(obj.ServerSideEncryption === "AES256" && obj.ContentLength > 0 && obj.ChecksumSHA256 && !obj.VersionId);
  }
  console.log("Verified signed relay, mTLS, tenant isolation, membership read and rolling keys");
}
inspect().catch(() => {
  console.error("Dedicated relay or backup check failed");
  process.exitCode = 1;
});
