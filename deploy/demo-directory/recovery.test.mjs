import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { upgrade } from "../../tools/shared-trial/schema.mjs";
import { restoreDirectory } from "./recovery.mjs";

test("shared recovery requires a complete, encrypted, verified SQLite assignment directory", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "recovery-test-"));
  t.after(() => rmSync(tmp, {recursive: true, force: true}));
  const path = join(tmp,"fixture.sqlite");
  const db = new DatabaseSync(path);
  t.after(() => db.close());
  const layout = upgrade(db);
  db.exec(`INSERT INTO users(id,email) VALUES('u','probe@example.invalid');
    INSERT INTO churches(id,name) VALUES('c','Probe');
    INSERT INTO userChurches(id,userId,churchId,personId) VALUES('l','u','c','p')`);
  const capture = () => {
    const data = readFileSync(path);
    return {
      Body: {transformToByteArray: async () => data},
      ChecksumSHA256: createHash("sha256").update(data).digest("base64"),
      ServerSideEncryption: "AES256"
    };
  };
  await assert.rejects(restoreDirectory(capture(),tmp));
  db.exec("INSERT INTO demoChurchStorage(churchId,engine) VALUES('c','sqlite2')");
  const obj = capture();
  const result = await restoreDirectory(obj,tmp);
  assert.deepEqual(result.layout,layout);
  assert.equal(result.links,1);
  assert.equal(result.assignments[0].churchId,'c');
  for (const change of [{ServerSideEncryption: null}, {ChecksumSHA256: "wrong"}, {VersionId:"extra"}]) {
    await assert.rejects(restoreDirectory({...obj,...change},tmp));
  }
});
