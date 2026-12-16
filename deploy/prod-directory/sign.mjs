import { S3Client, PutObjectCommand, GetObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import assert from "node:assert/strict";
const [op, key] = process.argv.slice(2);
assert(
  ["get", "put"].includes(op) && /^(bootstrap|production|recovery)\/[a-z0-9./-]+$/.test(key) && !key.includes(".."),
);
const s3 = new S3Client({ region: "us-east-2", requestChecksumCalculation: "WHEN_REQUIRED" });
const obj = { Bucket: "api-prod-directory-428019619026-us-east-2", Key: key };
const cmd =
  op === "get"
    ? new GetObjectCommand(obj)
    : new PutObjectCommand({ ...obj, IfNoneMatch: "*", ServerSideEncryption: "AES256" });
const url = await getSignedUrl(s3, cmd, {
  expiresIn: 900,
  unhoistableHeaders: new Set(["x-amz-server-side-encryption"]),
});
process.stdout.write(url);
