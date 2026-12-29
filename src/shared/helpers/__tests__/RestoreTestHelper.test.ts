import "reflect-metadata";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import { after, beforeEach, describe, it, mock } from "node:test";
import { gzipSync } from "node:zlib";
import { S3Client } from "@aws-sdk/client-s3";
import { sql } from "kysely";
import "@churchapps/apihelper";

// The real directory, church stores and restore function, with only S3 and the Lambda calls replaced.
const temp = mkdtempSync(join(tmpdir(), "restore-test-unit-"));
const stores = join(temp, "churches");
mkdirSync(stores);
for (const key of Object.keys(process.env)) if (key.endsWith("_CONNECTION_STRING")) delete process.env[key];
Object.assign(process.env, {
  STORE_DIR: stores,
  STORE_LAYOUT: resolve("tools/shared-trial/tenants-v1.json"),
  STORE_CANONICAL_CREATE: "true",
  AWS_REGION: "us-east-2",
  STAGE: "Prod",
  ENVIRONMENT: "Prod",
  AWS_LAMBDA_FUNCTION_NAME: "api-Prod-timer15Min",
  CHURCH_STORE_REGISTRATIONS: "1",
  PROD_DIRECTORY_SQLITE: "1",
  JWT_SECRET: "test-directory-key"
});
const { upgrade } = await import("../../../../tools/shared-trial/schema.mjs");
const { registerLanguage } = await import("../../../../tools/shared-trial/language.mjs");
const { directory } = await import("../../../../deploy/demo-directory/service.mjs");
const { restoreTest, pick } = await import("../../../../deploy/restore-test/restore.mjs");
const { execute } = createRequire(import.meta.url)("../../../../deploy/church-store/store.cjs");
const churches = ["CHURCH00001", "CHURCH00002", "CHURCH00003", "CHURCH00004", "CHURCH00005"];
const file = join(temp, "directory.sqlite");
const seed = new DatabaseSync(file);
upgrade(seed);
for (const [i, church] of churches.entries()) {
  seed.prepare("insert into churches(id, name, registrationDate) values (?, ?, ?)").run(church, church, `2026-0${i + 1}-01 00:00:00`);
  seed.prepare("insert into demoChurchStorage(churchId, engine) values (?, 'sqlite2')").run(church);
  await execute({ op: "create", church }, true);
}
seed.close();
const service = directory(file);

const objects = new Map<string, { body: Buffer; checksum?: string }>();
const s3 = Object.assign(new S3Client({ region: "us-east-2" }), {
  send: async (command: { constructor: { name: string }; input: { Bucket: string; Key?: string; Prefix?: string } }) => {
    const { Bucket, Key, Prefix } = command.input;
    if (command.constructor.name === "ListObjectsV2Command") {
      return { Contents: [...objects].filter(([k]) => k.startsWith(`${Bucket}/${Prefix}`)).map(([k, o]) => ({ Key: k.slice(Bucket.length + 1), Size: o.body.length })) };
    }
    const object = objects.get(`${Bucket}/${Key}`);
    // What S3 answers to a role that may only list part of the bucket.
    if (!object) throw Object.assign(new Error("secret value"), { name: "AccessDenied" });
    return { Body: Readable.from([object.body]), ServerSideEncryption: "AES256", ChecksumSHA256: object.checksum ?? createHash("sha256").update(object.body).digest("base64"), LastModified: new Date() };
  }
});
const snapshot = (source: string) => {
  const copy = join(temp, "copy.sqlite");
  const db = new DatabaseSync(source);
  registerLanguage(db);
  db.exec(`vacuum into '${copy}'`);
  db.close();
  const bytes = readFileSync(copy);
  rmSync(copy);
  return bytes;
};
const backUp = (church: string, slot = "churches") => objects.set(`rolling/production/${slot}/${church}.sqlite`, { body: gzipSync(snapshot(join(stores, `${church}.sqlite`))) });

let restores = 0;
let functionDown = false;
mock.module("@aws-sdk/client-lambda", {
  exports: {
    InvokeCommand: class { constructor(readonly input: { FunctionName: string; Payload: Buffer }) {} },
    LambdaClient: class {
      destroy() { return undefined; }
      async send({ input }: { input: { FunctionName: string; Payload: Buffer } }) {
        const payload = JSON.parse(input.Payload.toString("utf8"));
        if (input.FunctionName === "api-prod-restore-test") {
          restores++;
          if (functionDown) return { FunctionError: "Unhandled", Payload: Buffer.from("{}") };
          return { Payload: Buffer.from(JSON.stringify(await restoreTest(payload, { s3, bucket: "rolling", directoryBucket: "directory", random: () => 0 }))) };
        }
        const request = JSON.parse(payload.body).input;
        return { Payload: Buffer.from(JSON.stringify(input.FunctionName.includes("directory") ? await service.execute(request) : await execute(request, true))) };
      }
    }
  }
});
const send = mock.fn(async (..._args: unknown[]): Promise<void> => undefined);
mock.module("../TransactionalEmailHelper.js", { exports: { TransactionalEmailHelper: { sendTransactional: send } } });
mock.method(console, "error", () => undefined);
const { KyselyPool } = await import("../../infrastructure/KyselyPool.js");
const { withDemoChurch } = await import("../../infrastructure/demo/ChurchStore.js");
const { RestoreTestHelper } = await import("../RestoreTestHelper.js");

const TUESDAY = Date.UTC(2026, 11, 29, 8, 5); // 2:05 AM Central
const plenty = () => 800000;
const write = (church: string, module: string, statement: ReturnType<typeof sql>) => withDemoChurch(church, () => statement.execute(KyselyPool.getDb(module)));
const change = (church: string, id: string, created: string) => write(church, "membership", sql`insert into auditLogs(id, churchId, category, action, created) values (${id}, ${church}, 'person', 'update', ${created})`);
const email = () => send.mock.calls[0]?.arguments[5] as string;

after(async () => {
  await KyselyPool.destroyAll();
  await service.close();
  rmSync(temp, { recursive: true, force: true });
});

describe("RestoreTestHelper", () => {
  beforeEach(async () => {
    service.db.exec("delete from assignmentLocks");
    for (const church of churches) {
      await write(church, "membership", sql`delete from auditLogs`);
      await change(church, "AUDIT000001", "2026-12-28 12:00:00");
    }
    objects.clear();
    for (const church of churches) backUp(church);
    backUp("CHURCH00005", "weekly");
    objects.set("directory/production/shared.sqlite", { body: snapshot(file) });
    restores = 0;
    functionDown = false;
    send.mock.resetCalls();
  });

  it("runs once, on Tuesday between 2 and 5 AM Central, winter and summer", () => {
    assert.equal(RestoreTestHelper.dueDate(TUESDAY), "2026-12-29");
    assert.equal(RestoreTestHelper.dueDate(TUESDAY - 10 * 60000), undefined);
    assert.equal(RestoreTestHelper.dueDate(Date.UTC(2026, 11, 29, 11)), undefined);
    assert.equal(RestoreTestHelper.dueDate(Date.UTC(2026, 11, 30, 8, 5)), undefined);
    assert.equal(RestoreTestHelper.dueDate(Date.UTC(2026, 6, 14, 7, 5)), "2026-07-14");
  });

  it("restores four churches and stays quiet when the copies match", async () => {
    const result = await RestoreTestHelper.run(plenty, TUESDAY);
    assert.equal(email(), undefined);
    assert.deepEqual([result!.restored, result!.problems], [4, 0]);
    assert.equal(await RestoreTestHelper.run(plenty, TUESDAY + 30 * 60000), undefined);
    assert.equal(restores, 1);
  });

  it("waits for the next half hour when too little time is left", async () => {
    assert.equal(await RestoreTestHelper.run(() => 200000, TUESDAY), undefined);
    assert.equal((await RestoreTestHelper.run(plenty, TUESDAY + 30 * 60000))!.restored, 4);
  });

  it("reports a backup that stopped getting changes", async () => {
    await change("CHURCH00005", "AUDIT000002", "2026-12-29 03:00:00");
    assert.equal((await RestoreTestHelper.run(plenty, TUESDAY))!.problems, 1);
    assert.match(email(), /The new church: the copy is missing the latest changes/);
    assert.doesNotMatch(email(), /CHURCH0/);
  });

  it("allows for changes that are still on their way to the backup", async () => {
    await change("CHURCH00005", "AUDIT000002", "2026-12-29 07:55:00");
    assert.equal((await RestoreTestHelper.run(plenty, TUESDAY))!.problems, 0);
  });

  it("reports lost rows, damaged files and churches without a backup", async () => {
    for (let i = 0; i < 25; i++) await write("CHURCH00005", "membership", sql`insert into people(id, churchId, displayName) values (${"PERSON" + String(i).padStart(5, "0")}, 'CHURCH00005', 'Someone')`);
    objects.set("rolling/production/weekly/CHURCH00005.sqlite", { body: gzipSync(Buffer.from("not a database")) });
    objects.set("directory/production/shared.sqlite", { body: snapshot(file), checksum: "wrong" });
    objects.delete("rolling/production/churches/CHURCH00001.sqlite");
    await RestoreTestHelper.run(plenty, TUESDAY);
    assert.match(email(), /1 church has no backup at all/);
    assert.match(email(), /weekly copy of the new church could not be restored/);
    assert.match(email(), /people has 0 rows in the copy and 25 live/);
    assert.match(email(), /shared directory .* could not be restored \(Backup checksum mismatch\)/);
    assert.doesNotMatch(email(), /CHURCH0|secret value/);
    await write("CHURCH00005", "membership", sql`delete from people`);
  });

  it("says so when the test itself does not finish", async () => {
    functionDown = true;
    assert.equal((await RestoreTestHelper.run(plenty, TUESDAY))!.problems, 1);
    assert.match(email(), /did not finish/);
  });

  it("picks a new, a large, a small and a random church", () => {
    const sizes = new Map([["a", 5], ["b", 50], ["c", 1], ["d", 7], ["e", 9]]);
    assert.deepEqual([...pick(sizes, ["x", "a"], () => 0.99)], [["a", "new"], ["b", "large"], ["c", "small"], ["d", "random"]]);
    assert.deepEqual([...pick(new Map([["a", 5]]), [])], [["a", "large"]]);
  });
});
