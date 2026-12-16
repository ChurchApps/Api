import "reflect-metadata";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Kysely, MysqlDialect, sql } from "kysely";
import { directory } from "../../../../../deploy/demo-directory/service.mjs";
import { upgrade } from "../../../../../tools/shared-trial/schema.mjs";
import { ChurchRepo } from "../../../../modules/membership/repositories/ChurchRepo.js";
import { DeviceRepo } from "../../../../modules/messaging/repositories/DeviceRepo.js";
import { KyselyPool } from "../../KyselyPool.js";
import { demoDirectorySqliteEnabled, demoStore, registerLocalWorker, type Request } from "../ChurchStore.js";
import { DemoDialect } from "../DemoDialect.js";
import { createDemoDirectoryPool, demoDirectoryLanguage, withDemoDirectoryLanguage, type DirectoryTransport } from "../DemoDirectoryPool.js";

function setEnv(next: Record<string, string | undefined>, restore: (fn: () => void) => void) {
  const previous = Object.fromEntries(Object.keys(next).map((key) => [key, process.env[key]]));
  const assign = (values: typeof next) => {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  assign(next);
  restore(() => assign(previous));
}

test("deployed directory opt-in requires the complete demo environment", (t) => {
  setEnv({
    DEMO_DIRECTORY_SQLITE: "1",
    ENVIRONMENT: "demo",
    STAGE: "demo",
    AWS_REGION: "us-east-2",
    AWS_LAMBDA_FUNCTION_NAME: "api-demo-web"
  }, (cleanup) => t.after(cleanup));
  assert.equal(demoDirectorySqliteEnabled(), true);
  assert.equal(demoStore().sqliteDirectory, true);
  assert.equal(KyselyPool.getDb("commons"), KyselyPool.getDb("commons"));
  process.env.AWS_LAMBDA_FUNCTION_NAME = "api-Prod-web";
  assert.throws(() => KyselyPool.getDb("membership"), /requires a deployed demo function/);
  process.env.DEMO_DIRECTORY_SQLITE = "0";
  assert.equal(demoDirectorySqliteEnabled(), false);
  t.after(() => KyselyPool.destroyAll());
});

test("directory language is bounded and isolated between async requests", async () => {
  const seen: (string | undefined)[] = [];
  const pool = createDemoDirectoryPool((request) => {
    if (request.op === "query") seen.push(request.locale);
    return { ok: true, rows: [] };
  }, "membership", demoDirectoryLanguage);
  const db = new Kysely<unknown>({ dialect: new MysqlDialect({ pool }) });
  try {
    const query = () => sql`SELECT name FROM churches`.execute(db);
    await Promise.all([withDemoDirectoryLanguage("sv-SE,de;q=0.8", query), withDemoDirectoryLanguage("fr,".repeat(1000), query)]);
    await query();
    assert.ok(seen.includes("sv-SE,de;q=0.8"));
    assert.ok(seen.includes(Array(16).fill("fr").join(",")));
    assert.equal(seen.at(-1), undefined);
  } finally {
    await db.destroy();
  }
});

test("serialized directory transactions preserve result types and screen ownership", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "api-directory-client-"));
  const file = join(dir, "directory.sqlite");
  setEnv({ ENVIRONMENT: "dev", STORE_DIR: dir, AWS_LAMBDA_FUNCTION_NAME: undefined, DEMO_DIRECTORY_SQLITE: undefined }, (cleanup) => t.after(cleanup));
  const seed = new DatabaseSync(file);
  const layout = upgrade(seed);
  seed.exec("CREATE TABLE typeProbe (id INTEGER PRIMARY KEY, data BLOB, flag BIT, detail JSON_TEXT, created DATETIME)");
  seed.close();
  const service = directory(file);
  const wire = <T>(value: T) => JSON.parse(JSON.stringify(value)) as T;
  const transport: DirectoryTransport = async (request) => wire(await service.execute(wire(request)));
  const worker = createRequire(import.meta.url)("../../../../../deploy/church-store/store.cjs");
  registerLocalWorker((input: Request) => worker.execute(input), { sqliteDirectory: true, layout });
  const store = demoStore();
  const membership = new Kysely<unknown>({ dialect: new DemoDialect({ pool: createDemoDirectoryPool(transport) }, store, "membership") });
  const messaging = new Kysely<unknown>({ dialect: new DemoDialect({ pool: createDemoDirectoryPool(transport, "messaging") }, store, "messaging") });
  const commons = new Kysely<unknown>({ dialect: new MysqlDialect({ pool: createDemoDirectoryPool(transport, "commons") }) });
  t.after(async () => {
    await Promise.all([membership.destroy(), messaging.destroy(), commons.destroy()]);
    await service.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // A deployed registration loads its schema from the directory before it has
  // an assignment or a tenant file. Exercise the same empty scope and SQL.
  await store.run("", async () => {
    const { rows } = await sql<{ body: string }>`SELECT body FROM directoryLayouts WHERE version=1`.execute(membership);
    assert.deepEqual(JSON.parse(rows[0].body), layout);
    await assert.rejects(sql`SELECT * FROM people`.execute(membership), /requires an assigned church/);
  });
  await assert.rejects(commons.transaction().setIsolationLevel("serializable").execute(async (trx) => {
    await sql`INSERT INTO typeProbe (id) VALUES (1)`.execute(trx);
    throw new Error("discard write");
  }), /discard write/);
  const date = new Date("2026-12-15T18:00:00Z");
  const data = Buffer.from([0, 1, 2, 255]);
  await sql`INSERT INTO typeProbe VALUES (1, ${data}, ${true}, ${{ sample: true }}, ${date})`.execute(commons);
  assert.deepEqual((await sql`SELECT data, flag, detail, created FROM typeProbe`.execute(commons)).rows,
    [{ data, flag: true, detail: { sample: true }, created: date }]);
  await assert.rejects(sql`INSERT INTO typeProbe (id) VALUES (1)`.execute(commons), { code: "ER_DUP_ENTRY" });

  await KyselyPool.withDatabases(new Map([["membership", membership], ["messaging", messaging]]), async () => {
    const church = await new ChurchRepo().save({ name: "Screen Test", subDomain: "screentest" });
    const devices = new DeviceRepo();
    const pending = await devices.save({ deviceId: "directory-screen", secret: "test", pairingCode: "ABCD", lastActiveDate: new Date() });
    assert.equal((await devices.loadByDeviceId(pending.deviceId))?.id, pending.id);
    await devices.saveStatus(null, pending.id, { online: true });
    const original = await devices.loadByPairingCode("ABCD");
    assert.equal(original?.id, pending.id);
    assert(await devices.claim(original.id, { churchId: church.id, personId: "test-person" }, original));
    assert.equal(await devices.loadByPairingCode("ABCD"), null);
    const claimed = await devices.loadByDeviceId(pending.deviceId);
    assert.equal(claimed?.churchId, church.id);
    assert.equal(service.db.prepare("SELECT count(*) AS n FROM devices").get()?.n, 0);
    await devices.save({ ...claimed, churchId: null, pairingCode: "WXYZ" });
    assert.equal(await devices.loadById(church.id, claimed.id), null);
    assert.equal((await devices.loadByPairingCode("WXYZ"))?.churchId, null);
    assert.throws(() => service.db.prepare("UPDATE devices SET churchId=?").run(church.id), /CHECK constraint/);

    const endpoint = "https://push.example.invalid/path%2Ftest_suffix";
    const fcmToken = "webpush:" + JSON.stringify({ endpoint, keys: {} });
    const archived = await new ChurchRepo().save({ name: "Archived", subDomain: "archived" });
    const activeSubscription = await devices.save({ churchId: church.id, fcmToken });
    const archivedSubscription = await devices.save({ churchId: archived.id, fcmToken });
    service.db.prepare("UPDATE churches SET archivedDate=CURRENT_TIMESTAMP WHERE id=?").run(archived.id);
    service.db.prepare("UPDATE devices SET fcmToken=? WHERE id=?").run(fcmToken, pending.id);
    await devices.deleteByWebPushEndpoint(endpoint);
    assert.equal(await devices.loadById(church.id, activeSubscription.id), null);
    assert.equal(await devices.loadById(archived.id, archivedSubscription.id), null);
    assert.equal(await devices.loadByPairingCode("WXYZ"), null);

    // A legacy route may not have been indexed yet. Suppress it immediately
    // and let the bounded repair remove it without losing later renewals.
    const old = "https://push.example.invalid/unindexed";
    const token = "webpush:" + JSON.stringify({ endpoint: old, keys: {} });
    const legacy = await devices.save({ churchId: church.id, fcmToken: token });
    service.db.prepare("DELETE FROM demoOwnedRoutes WHERE kind='webpush' AND churchId=?").run(church.id);
    await devices.deleteByWebPushEndpoint(old);
    assert.equal(await devices.loadByWebPushEndpointInChurch(church.id, old), null);
    await devices.backfillWebPushRoutes(church.id);
    assert.equal(await devices.loadById(church.id, legacy.id), null);
    const renewed = await devices.save({ churchId: church.id, fcmToken: token });
    await devices.backfillWebPushRoutes(church.id);
    assert.equal((await devices.loadByWebPushEndpointInChurch(church.id, old))?.id, renewed.id);
  });
});
