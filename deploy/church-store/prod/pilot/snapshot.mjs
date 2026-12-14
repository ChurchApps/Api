import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";
import { S3Client, ListObjectsV2Command, GetObjectCommand } from "@aws-sdk/client-s3";
import lifecycle from "../../lifecycle.cjs";
import identity from "./identity.cjs";
const { church, person, user } = identity;
export async function checkSnapshot(Bucket, dir, serviceId) {
  const Prefix = "staging/pilot/churches/" + church + "/";
  const s3 = new S3Client({ region: "us-east-2" });
  const until = Date.now() + 150000;
  let last;
  while (Date.now() < until) {
    const result = await s3.send(new ListObjectsV2Command({ Bucket, Prefix }));
    assert(!result.IsTruncated);
    const item = result.Contents?.sort((a, b) => b.LastModified - a.LastModified)[0];
    if (item && item.Key !== last) {
      last = item.Key;
      assert(last.startsWith(Prefix) && last.endsWith(".sqlite") && Date.now() - item.LastModified < 9 * 86400000);
      const path = dir + "/restored.sqlite";
      const response = await s3.send(new GetObjectCommand({ Bucket, Key: last, ChecksumMode: "ENABLED" }));
      const bytes = await response.Body.transformToByteArray();
      assert(
        response.ServerSideEncryption === "AES256" &&
          response.VersionId &&
          response.ChecksumSHA256 === createHash("sha256").update(bytes).digest("base64"),
      );

      writeFileSync(path, bytes, { mode: 0o600 });
      const restored = new DatabaseSync(path, { readOnly: true });
      try {
        restored.exec("PRAGMA trusted_schema=OFF");
        lifecycle.verify(restored, church);
        const personRow = restored.prepare("SELECT id FROM people WHERE churchId=?").get(church);
        if (
          personRow?.id === person &&
          restored.prepare("SELECT userId FROM roleMembers WHERE churchId=?").get(church)?.userId === user &&
          (!serviceId ||
            restored.prepare("SELECT id FROM services WHERE churchId=? AND id=?").get(church, serviceId)?.id ===
              serviceId)
        ) {
          console.log(
            "Verified encrypted versioned S3 snapshot, SHA-256, SQLite integrity, schema, person and role" +
              (serviceId ? " and live API write" : ""),
          );
          return;
        }
      } finally {
        restored.close();
      }
    }
    await delay(5000);
  }
  throw Error("No matching offsite snapshot before deadline");
}
