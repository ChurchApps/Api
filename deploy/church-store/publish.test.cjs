const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { test } = require("node:test");
const { destination, publish } = require("./prod/ironwood/publish.cjs");

const church = "Hchi650pfrH";
const bucket = "api-prod-church-storage-bucket-local";
const incoming = "staging/ironwood/churches/" + church + "/";
const time = "20261214T042201.101Z";
const uuid = "01234567-1234-1234-1234-123456789012";
const key = incoming + time + "-periodic-" + uuid + ".sqlite";
const dest = "production/churches/" + church + "/" + time + "-" + uuid + "/" + church + ".sqlite";

test("backup keys preserve identity, chronology and retries without embedding a name", () => {
  assert.equal(destination(key), dest);
  assert.equal(destination(key.replace("periodic", "iron-backup")), dest);
  assert.notEqual(destination(key.replace(".sqlite", "-retry-" + uuid + ".sqlite")), dest);
  for (const invalid of [key.replace(church, "CHU00000001"), key + ".bak", key.replace(time, "../" + time), dest]) {
    assert.throws(() => destination(invalid));
  }
});

function fixture() {
  const data = Buffer.from("snapshot");
  const state = { writes: [], checksum: createHash("sha256").update(data).digest("base64") };
  state.send = async ({ input }) => {
    assert.equal(input.Bucket, bucket);
    if (input.Prefix === incoming) {
      if (!input.ContinuationToken) return { IsTruncated: true, NextContinuationToken: "more" };
      return { Contents: [{ Key: key, Size: data.length }] };
    }
    if (input.Prefix) {
      assert.equal(input.Prefix, "production/churches/" + church + "/");
      return { Contents: state.writes.map(({ Key, Body }) => ({ Key, Size: Body.length })) };
    }
    if (input.Key === key) return {
      ContentLength: data.length, ServerSideEncryption: "AES256", VersionId: "v1",
      ChecksumSHA256: state.checksum, Body: { transformToByteArray: async () => data }
    };
    assert.equal(input.Key, dest);
    assert.equal(input.IfNoneMatch, "*");
    assert.equal(input.ServerSideEncryption, "AES256");
    assert.deepEqual(input.Body, data);
    state.writes.push(input);
    return { VersionId: "v2", ChecksumSHA256: input.ChecksumSHA256 };
  };
  return state;
}
test("publishing is paginated, append-only and safe to repeat", async () => {
  const s3 = fixture();
  assert.deepEqual(await publish(s3, bucket), { copied: 1, total: 1 });
  assert.deepEqual(await publish(s3, bucket), { copied: 0, total: 1 });
  assert.equal(s3.writes.length, 1);
});
test("a mismatched checksum or unexpected bucket prevents publication", async () => {
  const s3 = fixture();
  await assert.rejects(publish(s3, "other-bucket"));
  s3.checksum = "mismatch";
  await assert.rejects(publish(s3, bucket));
  assert.equal(s3.writes.length, 0);
});
