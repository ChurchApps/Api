import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { Kysely } from "kysely";
import { createPool } from "mysql2";
import { createConnection, type RowDataPacket } from "mysql2/promise";
import { KyselyPool } from "../../src/shared/infrastructure/KyselyPool.js";
import { demoStore, registerLocalWorker } from "../../src/shared/infrastructure/demo/ChurchStore.js";
import { DemoDialect } from "../../src/shared/infrastructure/demo/DemoDialect.js";
import { runTenantJob } from "../../src/shared/infrastructure/demo/tenantJobs.js";
import { ScheduledNotificationRepo } from "../../src/modules/messaging/repositories/ScheduledNotificationRepo.js";
import { up } from "../migrations/messaging/2026-11-02_scheduled_notifications.js";

const source = process.env.MEMBERSHIP_CONNECTION_STRING;
const require = createRequire(import.meta.url);

test("tenant jobs preserve the global action and result without demo storage", async () => {
  assert.equal(demoStore(), undefined);
  let count = 0;
  assert.equal(await runTenantJob(async () => ++count), 1);
  assert.equal(count, 1);
});

test("overlapping tenant jobs claim each scheduled notification once on MySQL or SQLite", { skip: !source }, async (t) => {
  const url = new URL(source);
  assert(["localhost", "127.0.0.1"].includes(url.hostname));
  assert(!process.env.AWS_LAMBDA_FUNCTION_NAME);
  const sql = await createConnection(url.toString());
  const schema = "tenant_jobs_" + randomBytes(6).toString("hex");
  const workerRoot = mkdtempSync(join(tmpdir(), "tenant-jobs-"));
  const [first, missing, second, third, fourth, archived, legacy] = Array.from(
    { length: 7 },
    (_, i) => "JOBS000000" + (i + 1),
  );
  const active = [first, second, third, fourth];
  const scheduledId = "NOTICE00001";
  process.env.ENVIRONMENT = "dev";
  process.env.STORE_DIR = workerRoot;
  t.after(async () => {
    try {
      await sql.query("DROP DATABASE IF EXISTS " + schema);
    } finally {
      await sql.end();
      rmSync(workerRoot, { recursive: true, force: true });
    }
  });

  await sql.query("CREATE DATABASE " + schema + " CHARACTER SET utf8mb4");
  await sql.changeUser({ database: schema });
  await sql.query("CREATE TABLE churches (id CHAR(11) PRIMARY KEY, archivedDate DATETIME)");
  await sql.query("CREATE TABLE demoChurchStorage (churchId VARCHAR(11) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY, engine VARCHAR(8) NOT NULL)");
  for (const church of [...active, missing, archived, legacy]) {
    await sql.execute("INSERT INTO churches VALUES (?, ?)", [church, church === archived ? "2026-01-01" : null]);
    if (church !== legacy) await sql.execute("INSERT INTO demoChurchStorage VALUES (?, 'sqlite')", [church]);
  }

  const worker = require("../../deploy/church-store/store.cjs");
  registerLocalWorker((input) => worker.execute(input));
  const store = demoStore();
  assert(store);
  url.pathname = "/" + schema;
  const databases = new Map(
    ["membership", "messaging"].map((module) => [
      module,
      new Kysely({ dialect: new DemoDialect({ pool: createPool(url.toString()) }, store, module) }),
    ]),
  );

  try {
    await up(databases.get("messaging"));
    const [columns] = await sql.query<RowDataPacket[]>(
      `SELECT column_name AS name, data_type AS kind, is_nullable='NO' AS required, column_key='PRI' AS pk, column_default AS def
       FROM information_schema.columns WHERE table_schema=? AND table_name='scheduledNotifications' ORDER BY ordinal_position`,
      [schema],
    );
    const layout = [{ module: "messaging", name: "scheduledNotifications", columns, indexes: [] }];
    for (const church of [...active, archived]) {
      await store.call({ op: "create", church, layout });
      await store.call({
        op: "query", module: "messaging", church,
        sql: "INSERT INTO scheduledNotifications (id, churchId, audience, title, message, sendAt) VALUES (?, ?, 'church', 'Title', 'Message', '2026-01-01 00:00:00')",
        args: [scheduledId, church],
      });
    }
    await sql.execute(
      "INSERT INTO scheduledNotifications (id, churchId, audience, title, message, sendAt) VALUES (?, ?, 'church', 'Title', 'Message', '2026-01-01 00:00:00')",
      [scheduledId, legacy],
    );

    const repo = new ScheduledNotificationRepo();
    const claimed: string[] = [];
    const run = () => {
      let mysql = 0;
      let concurrent = 0;
      let peak = 0;
      const action = async () => {
        if (store.current()?.sqlite) peak = Math.max(peak, ++concurrent);
        else mysql++;
        try {
          const due = await repo.loadDue();
          await wait(10);
          for (const row of due) {
            if (await repo.claim(row.id)) claimed.push(row.churchId);
          }
        } finally {
          if (store.current()?.sqlite) concurrent--;
        }
      };
      return KyselyPool.withDatabases(databases, async () => {
        await assert.rejects(runTenantJob(action), (err: AggregateError) => {
          assert(err instanceof AggregateError);
          assert.equal(err.errors.length, 1);
          assert.match(err.message, new RegExp(missing));
          return true;
        });
        assert.equal(mysql, 1);
        assert.equal(peak, 3);
      });
    };

    await Promise.all([run(), run()]);
    await run();
    assert.deepEqual(claimed.sort(), [...active, legacy].sort());

    const [mysqlRows] = await sql.query<RowDataPacket[]>("SELECT status, attemptCount FROM scheduledNotifications");
    assert.deepEqual(mysqlRows.map(({ status, attemptCount }) => ({ status, attemptCount })), [
      { status: "processing", attemptCount: 1 },
    ]);
    for (const church of [...active, archived]) {
      const reply = await store.call({
        op: "query", module: "messaging", church,
        sql: "SELECT status, attemptCount FROM scheduledNotifications", args: [],
      });
      assert.deepEqual(reply.rows?.map(({ status, attemptCount }) => ({ status, attemptCount })), [
        church === archived ? { status: "pending", attemptCount: 0 } : { status: "processing", attemptCount: 1 },
      ]);
    }

    // Remove the last assignment while the first wave is in flight.
    await sql.execute("DELETE FROM demoChurchStorage WHERE churchId = ?", [missing]);
    const began: string[] = [];
    const assignmentRemoved = Promise.withResolvers<void>();
    await KyselyPool.withDatabases(databases, async () => {
      await assert.rejects(runTenantJob(async () => {
        const church = store.current()?.church;
        began.push(church || legacy);
        if (!church) return;
        if (church === first) {
          try {
            await sql.execute("DELETE FROM demoChurchStorage WHERE churchId = ?", [fourth]);
          } finally {
            assignmentRemoved.resolve();
          }
        }
        await assignmentRemoved.promise;
      }), new RegExp(fourth));
    });
    assert.deepEqual(began.sort(), [legacy, first, second, third].sort());
  } finally {
    await Promise.all([...databases.values()].map((db) => db.destroy()));
  }
});
