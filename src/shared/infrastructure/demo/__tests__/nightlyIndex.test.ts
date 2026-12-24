import "reflect-metadata";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, beforeEach, describe, it, mock } from "node:test";
import { sql } from "kysely";
// Loads .env on import; load it now so the MySQL strings deleted below stay deleted.
import "@churchapps/apihelper";

// The real directory and church stores, with only the relay between them and the API replaced.
const temp = mkdtempSync(join(tmpdir(), "nightly-index-"));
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
  AWS_LAMBDA_FUNCTION_NAME: "api-Prod-timerMidnight",
  CHURCH_STORE_REGISTRATIONS: "1",
  PROD_DIRECTORY_SQLITE: "1",
  JWT_SECRET: "test-directory-key"
});
const { upgrade } = await import("../../../../../tools/shared-trial/schema.mjs");
const { directory } = await import("../../../../../deploy/demo-directory/service.mjs");
const { execute } = createRequire(import.meta.url)("../../../../../deploy/church-store/store.cjs");
const file = join(temp, "directory.sqlite");
const seed = new DatabaseSync(file);
upgrade(seed);
const [idle, busy, broken] = ["IDLE0000001", "BUSY0000001", "BROKEN00001"];
for (const church of [idle, busy, broken]) {
  seed.prepare("insert into churches(id, name) values (?, ?)").run(church, church);
  seed.prepare("insert into demoChurchStorage(churchId, engine) values (?, 'sqlite2')").run(church);
  if (church !== broken) await execute({ op: "create", church }, true);
}
seed.close();
const service = directory(file);

let churchCalls: string[] = [];
let beforeReply: ((input: { church: string; sql: string }) => Promise<void>) | undefined;
mock.module("@aws-sdk/client-lambda", {
  exports: {
    InvokeCommand: class { constructor(readonly input: { FunctionName: string; Payload: Buffer }) {} },
    LambdaClient: class {
      async send({ input }: { input: { FunctionName: string; Payload: Buffer } }) {
        const request = JSON.parse(JSON.parse(input.Payload.toString("utf8")).body).input;
        let reply;
        if (input.FunctionName.includes("directory")) reply = await service.execute(request);
        else {
          churchCalls.push(request.church);
          reply = await execute(request, true).catch(() => ({ ok: false, church: request.church }));
          const hook = beforeReply;
          beforeReply = undefined;
          await hook?.(request);
        }
        return { Payload: Buffer.from(JSON.stringify(reply)) };
      }
    }
  }
});

const { KyselyPool } = await import("../../KyselyPool.js");
const { withDemoChurch, demoStore } = await import("../ChurchStore.js");
const { indexNightlyWork, nightlyScans } = await import("../nightlyIndex.js");
const { runTenantJob, withScanDeadline } = await import("../tenantJobs.js");

const write = (church: string, module: string, statement: ReturnType<typeof sql>) =>
  withDemoChurch(church, () => statement.execute(KyselyPool.getDb(module)));
const notify = (church: string, id: string) => write(church, "messaging", sql`insert into notifications(id, churchId, personId, message, isNew, deliveryMethod)
  values (${id}, ${church}, 'PERSON00001', 'Hello', 1, 'email')`);
const toVisit = (scan: string) => demoStore().sqliteChurches(true, false, scan);
const index = () => indexNightlyWork(nightlyScans, Infinity);

after(async () => {
  await KyselyPool.destroyAll();
  await service.close();
  rmSync(temp, { recursive: true, force: true });
});

describe("indexNightlyWork", () => {
  beforeEach(async () => {
    service.db.exec("delete from demoOwnedRoutes where kind='emptyScan'; delete from assignmentLocks");
    await write(idle, "messaging", sql`delete from notifications`);
    await write(busy, "messaging", sql`delete from notifications`);
    churchCalls = [];
  });

  it("leaves a scan only the churches with work and the ones it could not read", async () => {
    await notify(busy, "NOTE0000001");
    assert.deepEqual(await index(), { checked: 3, left: 0, failed: 1 });
    assert.deepEqual(await toVisit("dailyEmails"), [broken, busy]);
    for (const scan of nightlyScans.filter((name) => name !== "dailyEmails")) assert.deepEqual(await toVisit(scan), [broken], scan);
  });

  it("finds work that comes due while a hint lasts", async () => {
    await write(busy, "membership", sql`insert into auditLogs(id, churchId, category, action, created) values ('AUDIT000001', ${busy}, 'c', 'a', DATE_SUB(NOW(), INTERVAL 361 DAY))`);
    await write(busy, "giving", sql`insert into donations(id, churchId, status, donationDate) values ('GIFT0000001', ${busy}, 'failed', CURDATE())`);
    await index();
    assert.deepEqual(await toVisit("purgeAuditLogs"), [broken, busy]);
    assert.deepEqual(await toVisit("dunningEmails"), [broken, busy]);
  });

  it("brings a church back as soon as work is written", async () => {
    await index();
    await notify(idle, "NOTE0000002");
    await write(idle, "membership", sql`insert into ${sql.table("groups")}(id, churchId, name, attendanceReminders) values ('GROUP000001', ${idle}, 'Youth', 1)`);
    await write(idle, "giving", sql`insert into donations(id, churchId, status, donationDate) values ('GIFT0000002', ${idle}, 'complete', CURDATE())`);
    assert.ok((await toVisit("dailyEmails")).includes(idle));
    assert.ok((await toVisit("remindGroupAttendance")).includes(idle));
    assert.ok(!(await toVisit("dunningEmails")).includes(idle));
    await write(idle, "giving", sql`update donations set status=${"failed"} where id='GIFT0000002'`);
    assert.ok((await toVisit("dunningEmails")).includes(idle));
  });

  it("does not hide work written between the check and the hint", async () => {
    beforeReply = async () => { await notify(idle, "NOTE0000003"); };
    await indexNightlyWork(["dailyEmails"], Infinity);
    assert.ok((await toVisit("dailyEmails")).includes(idle));
  });

  it("hides nothing once its time is up", async () => {
    assert.deepEqual(await indexNightlyWork(nightlyScans, Date.now() - 1), { checked: 0, left: 3, failed: 0 });
    assert.deepEqual(churchCalls, []);
    assert.equal((await toVisit("dailyEmails")).length, 3);
  });

  it("does not repeat a finished scan or a visited church on a retry whose church list has changed", async () => {
    await notify(busy, "NOTE0000004");
    await notify(idle, "NOTE0000005");
    const run = { id: "tonight", unfinished: [] as string[] };
    const visited: string[] = [];
    const attempt = () => withScanDeadline(Date.now() + 60000, () => runTenantJob(async () => {
      const church = demoStore().current().church;
      visited.push(church);
      await write(church, "messaging", sql`update notifications set deliveryMethod='complete'`);
    }, false, "dailyEmails"), run).catch((): void => undefined);
    // The first attempt stopped after BUSY, and its work is done, so BUSY is no longer in the list.
    service.db.prepare("insert into assignmentLocks(lockKey, owner, expiresAt) values ('timer:scan-pass:dailyEmails', ?, unixepoch()+1000)")
      .run(JSON.stringify({ id: "tonight", start: "", last: busy, done: false }));
    await write(busy, "messaging", sql`update notifications set deliveryMethod='complete'`);
    await index();
    assert.ok(!(await toVisit("dailyEmails")).includes(busy));
    await attempt();
    await attempt();
    assert.deepEqual(visited, [idle]);
  });
});
