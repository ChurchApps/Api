// Compatibility for the already-running worker. The worker can only append to
// its original ingress prefix. No bucket, path or identity comes from the caller.
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { GetObjectCommand, PutObjectCommand, ListObjectsV2Command, S3Client } = require("@aws-sdk/client-s3");
const church = "Hchi650pfrH";
const incoming = "staging/ironwood/churches/" + church + "/";
const archive = "production/churches/" + church + "/";
function destination(key) {
  assert(key.startsWith(incoming));
  const name = key.slice(incoming.length);
  const match = /^(\d{8}T\d{6}\.\d{3}Z)-(?:iron-(?:import|backup|freeze)|periodic|pre-restore|pre-upgrade|drill)-([a-f0-9-]{36}(?:-retry-[a-f0-9-]{36})?)\.sqlite$/.exec(name);
  assert(match, "Unexpected backup filename");
  return archive + match[1] + "-" + match[2] + "/" + church + ".sqlite";
}
async function list(s3, Bucket, Prefix) {
  const items = new Map();
  let token;
  do {
    const page = await s3.send(new ListObjectsV2Command({ Bucket, Prefix, ContinuationToken: token }));
    for (const file of page.Contents || []) items.set(file.Key, file.Size);
    token = page.NextContinuationToken;
    assert(!page.IsTruncated || token);
  } while (token);
  return items;
}
async function publish(s3, Bucket) {
  assert(/^api-prod-church-storage-bucket-[a-z0-9]+$/.test(Bucket));
  const uploads = await list(s3, Bucket, incoming);
  const existing = await list(s3, Bucket, archive);
  let copied = 0;
  let failed = 0;
  for (const [key, size] of uploads) {
    try {
      const Key = destination(key);
      assert(size > 0 && size <= 128 * 1024 * 1024);
      if (existing.has(Key)) {
        assert.equal(existing.get(Key), size);
        continue;
      }
      const input = await s3.send(new GetObjectCommand({ Bucket, Key: key, ChecksumMode: "ENABLED" }));
      assert(input.ServerSideEncryption === "AES256" && input.VersionId && input.ContentLength === size);
      const Body = await input.Body.transformToByteArray();
      const ChecksumSHA256 = createHash("sha256").update(Body).digest("base64");
      assert(Body.length === size && input.ChecksumSHA256 === ChecksumSHA256);
      const result = await s3.send(new PutObjectCommand({
        Bucket, Key, Body, ChecksumSHA256, ServerSideEncryption: "AES256", IfNoneMatch: "*"
      }));
      assert(result.VersionId && result.ChecksumSHA256 === ChecksumSHA256);
      copied++;
    } catch {
      failed++;
    }
    if (copied >= 20) break;
  }
  if (failed) throw Error("Failed to publish " + failed + " snapshot(s)");
  return { copied, total: uploads.size };
}
exports.handler = () => publish(new S3Client({ region: "us-east-2" }), process.env.BUCKET);
exports.publish = publish;
exports.destination = destination;
