// No long-lived AWS credentials on EC2. Bind each write to its exact key,
// encrypted uploads and an absent destination.
import assert from "node:assert/strict";
import { S3Client, PutObjectCommand, GetObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
const [Bucket, prefix] = process.argv.slice(2);
assert(/^api-prod-church-storage-bucket-[a-z0-9]+$/.test(Bucket) && /^staging\/[a-f0-9]{32}$/.test(prefix));
const client = new S3Client({ region: "us-east-2", requestChecksumCalculation: "WHEN_REQUIRED" });
const urls = {};
for (const name of ["app.tgz", "source.sqlite", "receipt.json", "result"]) {
  const params = { Bucket, Key: prefix + "/" + name };
  const command =
    name === "app.tgz"
      ? new GetObjectCommand(params)
      : new PutObjectCommand({ ...params, IfNoneMatch: "*", ServerSideEncryption: "AES256" });
  const url = await getSignedUrl(client, command, { expiresIn: 1800 });
  const parsed = new URL(url);
  assert.equal(parsed.origin, "https://" + Bucket + ".s3.us-east-2.amazonaws.com");
  if (name !== "app.tgz")
    for (const h of ["if-none-match", "x-amz-server-side-encryption"])
      assert(parsed.searchParams.get("X-Amz-SignedHeaders").split(";").includes(h));
  urls[name] = url;
}
process.stdout.write(JSON.stringify(urls));
