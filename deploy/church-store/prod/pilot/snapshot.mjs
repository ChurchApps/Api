import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";
import { S3Client, GetBucketVersioningCommand, GetObjectCommand } from "@aws-sdk/client-s3";
import lifecycle from "../../lifecycle.cjs";
import identity from "./identity.cjs";
const { church, person, user } = identity;
async function restore(s3, Bucket, Key, path, serviceId) {
  let response;
  try {
    response = await s3.send(new GetObjectCommand({ Bucket, Key, ChecksumMode: "ENABLED" }));
  } catch (error) {
    if (error.name === "NoSuchKey") return false;
    throw error;
  }
  const bytes = await response.Body.transformToByteArray();
  assert(
    response.ServerSideEncryption === "AES256" &&
      response.VersionId === undefined &&
      response.ContentLength === bytes.length &&
      bytes.length > 0 &&
      response.ChecksumSHA256 === createHash("sha256").update(bytes).digest("base64"),
    "Unexpected snapshot metadata for " + Key,
  );

  writeFileSync(path, bytes, { mode: 0o600 });
  const restored = new DatabaseSync(path, { readOnly: true });
  try {
    const meta = lifecycle.verify(restored, church);
    const table = (module, name) => lifecycle.physical(module, name, meta.physicalVersion);
    // The weekly snapshot can precede changes made during activation.
    if (serviceId) {
      const personRow = restored
        .prepare("SELECT id FROM " + table("membership", "people") + " WHERE churchId=? AND id=?")
        .get(church, person);
      const member = restored
        .prepare("SELECT userId FROM " + table("membership", "roleMembers") + " WHERE churchId=? AND userId=?")
        .get(church, user);
      const service = restored
        .prepare("SELECT id FROM " + table("attendance", "services") + " WHERE churchId=? AND id=?")
        .get(church, serviceId);
      if (personRow?.id !== person || member?.userId !== user || service?.id !== serviceId) return false;
    }
    console.log("Verified encrypted rolling snapshot", Key, bytes.length, "bytes");
    return true;
  } finally {
    restored.close();
  }
}

export async function checkSnapshot(Bucket, dir, serviceId, waitForUpload) {
  assert(Bucket === "api-prod-church-rolling-428019619026-us-east-2" && serviceId);
  const s3 = new S3Client({ region: "us-east-2" });
  const { Status } = await s3.send(new GetBucketVersioningCommand({ Bucket }));
  assert(Status === undefined, "Rolling backup bucket must be unversioned");
  const until = Date.now() + (waitForUpload ? 16 * 60000 : 0);
  for (const kind of ["churches", "weekly"]) {
    const Key = "production/" + kind + "/" + church + ".sqlite";
    const path = dir + "/restored-" + kind + ".sqlite";
    while (!(await restore(s3, Bucket, Key, path, kind === "churches" ? serviceId : undefined))) {
      const wait = until - Date.now();
      assert(wait > 0, "No matching offsite snapshot for " + Key);
      await delay(Math.min(wait, 15000));
    }
  }
  console.log("Verified pilot person, role and API service in the active snapshot");
}
