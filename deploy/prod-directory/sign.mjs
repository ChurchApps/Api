import { S3Client, GetObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import assert from "node:assert/strict";
const [key] = process.argv.slice(2);
assert(/^production\/((?:bi)?weekly\/)?(shared|verses)\.sqlite$/.test(key));
const s3 = new S3Client({ region: "us-east-2", requestChecksumCalculation: "WHEN_REQUIRED" });
const obj = { Bucket: "api-prod-directory-428019619026-us-east-2", Key: key };
process.stdout.write(await getSignedUrl(s3, new GetObjectCommand(obj), { expiresIn: 900 }));
