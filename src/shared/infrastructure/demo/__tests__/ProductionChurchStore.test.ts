import "reflect-metadata";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Kysely, MysqlDialect, sql } from "kysely";
import { directory } from "../../../../../deploy/demo-directory/service.mjs";
import { upgrade } from "../../../../../tools/shared-trial/schema.mjs";
import { TaskRepo } from "../../../../modules/doing/repositories/TaskRepo.js";
import { KyselyPool } from "../../KyselyPool.js";
import { demoStore, missingPublicChurch, registerDemoPool } from "../ChurchStore.js";
import { DemoDialect } from "../DemoDialect.js";
import { createDemoDirectoryPool } from "../DemoDirectoryPool.js";
import { relayClient } from "../relayClient.js";
import { runWebhookSweep } from "../tenantJobs.js";
import { ironwoodId } from "../ironwood.js";
import { productionDirectorySqliteEnabled } from "../productionChurchStorage.js";
import { pilotChurch, pilotUser, withPilotIdentity } from "../productionPilot.js";

function productionEnvironment(t: { after: (fn: () => void) => void }, sqlite = false) {
  const state: Record<string, string | undefined> = {
    AWS_REGION: "us-east-2",
    STAGE: "Prod",
    ENVIRONMENT: "Prod",
    AWS_LAMBDA_FUNCTION_NAME: "api-Prod-web",
    CHURCH_STORE_REGISTRATIONS: "1",
    JWT_SECRET: "test-directory-key",
    SQLITE_SIGNING_SLOT: undefined,
    SQLITE_SIGNING_KEY: undefined,
    PROD_DIRECTORY_SQLITE: sqlite ? "1" : undefined,
    DEMO_DIRECTORY_SQLITE: undefined,
    ...Object.fromEntries(Object.keys(process.env).filter((key) => key.endsWith("_CONNECTION_STRING")).map((key) => [key, undefined])),
    MEMBERSHIP_CONNECTION_STRING: undefined
  };
  const assign = (env: typeof state) => {
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  const old = Object.fromEntries(Object.keys(state).map((key) => [key, process.env[key]]));
  t.after(() => assign(old));
  assign(state);
}

test("production store places an empty church scope in MySQL by default", async (t) => {
  productionEnvironment(t);
  registerDemoPool(() => { throw new Error("no database lookup expected"); });

  const store = demoStore();
  assert.ok(store);
  for (const church of [undefined, "", "0"] as unknown as string[]) {
    assert.deepEqual(await store.placement(church), { church, sqlite: false, owned: false });
    assert.equal(await store.owns(church), false);
    assert.equal(await store.assigned(church), false);
  }
});

test("production directory flag fails closed with the wrong runtime or backend configuration", (t) => {
  productionEnvironment(t, true);
  for (const name of [
    "web", "socket", "mcpAuthorizer", "migrate", "timer15Min", "timerMidnight", "timerScheduledTasks", "timerWebhooks", "sesFeedback"
  ]) {
    process.env.AWS_LAMBDA_FUNCTION_NAME = "api-Prod-" + name;
    assert.equal(productionDirectorySqliteEnabled(), true);
  }
  process.env.AWS_LAMBDA_FUNCTION_NAME = "api-Prod-directory";
  assert.throws(productionDirectorySqliteEnabled, /requires a deployed production API function/);
  process.env.AWS_LAMBDA_FUNCTION_NAME = "api-Prod-web";
  delete process.env.CHURCH_STORE_REGISTRATIONS;
  assert.throws(productionDirectorySqliteEnabled, /requires production church storage/);
  process.env.CHURCH_STORE_REGISTRATIONS = "1";
  process.env.MEMBERSHIP_CONNECTION_STRING = "";
  assert.throws(productionDirectorySqliteEnabled, /must not have MySQL credentials/);
});

test("production directory transport signs the private relay request", async (t) => {
  productionEnvironment(t, true);
  class InvokeCommand {
    constructor(readonly input: { FunctionName: string; Payload: Buffer }) {}
  }
  const send = t.mock.fn(async ({ input }: InvokeCommand) => {
    assert.equal(input.FunctionName, process.env.SQLITE_SIGNING_SLOT ? "api-Prod-signed-a-directory" : "api-Prod-directory");
    const { body, mac } = JSON.parse(input.Payload.toString("utf8"));
    const key = createHmac("sha256", process.env.SQLITE_SIGNING_KEY || process.env.JWT_SECRET).update("api-Prod-directory/v1").digest("hex");
    assert.equal(mac, createHmac("sha256", key).update(body).digest("hex"));
    const request = JSON.parse(body);
    assert.deepEqual(request.input, { op: "query", module: "membership", sql: "select 1", args: [] });
    assert(request.until > Date.now() && request.until <= Date.now() + 25000);
    return { Payload: Buffer.from(JSON.stringify({ ok: true, rows: [{ ok: 1 }] })) };
  });
  const LambdaClient = class { send = send; };
  t.mock.module("@aws-sdk/client-lambda", { exports: { LambdaClient, InvokeCommand } });
  assert.equal(createRequire(import.meta.url)("@aws-sdk/client-lambda").InvokeCommand, InvokeCommand);
  const db = new Kysely({ dialect: new MysqlDialect({ pool: createDemoDirectoryPool() }) });
  t.after(() => db.destroy());
  assert.deepEqual((await sql`select 1`.execute(db)).rows, [{ ok: 1 }]);
  process.env.SQLITE_SIGNING_SLOT = "a";
  process.env.SQLITE_SIGNING_KEY = "c".repeat(64);
  assert.deepEqual((await sql`select 1`.execute(db)).rows, [{ ok: 1 }]);
  delete process.env.SQLITE_SIGNING_KEY;
  await assert.rejects(sql`select 1`.execute(db));
  assert.equal(send.mock.callCount(), 2);
});

test("frozen SDK pools retire only between calls and relay failures never replay a write", async (t) => {
  let now = 100000;
  t.mock.method(Date, "now", () => now);
  const errors: string[] = [];
  t.mock.method(console, "error", (message: string) => errors.push(message));
  const complete = Promise.withResolvers<void>();
  const reset = Object.assign(Error("fixture secret"), { code: "ECONNRESET", name: "TimeoutError" });
  let clients = 0;
  let retired = 0;
  let calls = 0;
  class LambdaClient {
    constructor(options: object) {
      clients++;
      assert.deepEqual(options, { region: "us-east-2", maxAttempts: 1 });
    }
    destroy() { retired++; }
    async send() {
      calls++;
      if (calls === 2) await complete.promise;
      if (calls === 4) throw reset;
    }
  }
  t.mock.module("@aws-sdk/client-lambda", { exports: { LambdaClient, InvokeCommand: class {} } });
  const send = relayClient("church");
  const request = () => send("fixture", Buffer.from("commit"));
  await request();
  now += 29000;
  const pending = request();
  now += 2000;
  await request();
  assert.equal(clients, 1);
  assert.equal(retired, 0);
  complete.resolve();
  await pending;
  now += 30000;
  await assert.rejects(request(), error => error === reset);
  assert.equal(clients, 2);
  assert.equal(retired, 1);
  assert.equal(calls, 4);
  assert.deepEqual(errors, ["SQLite relay SDK church reset fresh"]);
});

test("production SQLite routes canonical assignments and preserves the isolated pilot scope", async (t) => {
  productionEnvironment(t, true);
  const temp = mkdtempSync(join(tmpdir(), "prod-directory-runtime-"));
  const file = join(temp, "directory.sqlite");
  const seed = new DatabaseSync(file);
  upgrade(seed);
  const [inactive, active, paused, indexed, negativeCached] = ["A2345678901", "B2345678901", "C2345678901", "D2345678901", "E2345678901"];
  const churches = seed.prepare("insert into churches(id, name) values (?, ?)");
  const placements = seed.prepare("insert into demoChurchStorage(churchId, engine) values (?, ?)");
  const routes = seed.prepare("insert into demoOwnedRoutes(kind, routeKey, churchId, entityId) values (?, ?, ?, ?)");
  for (const church of [
    inactive, active, paused, indexed, negativeCached, "97", ironwoodId, pilotChurch
  ]) {
    churches.run(church, church);
    placements.run(church, church === paused ? "mysql" : "sqlite2");
  }
  for (const church of [inactive, indexed]) routes.run("inactive", church, church, null);
  for (const church of [active, indexed, inactive, pilotChurch, paused]) {
    routes.run("domain", church.toLowerCase() + ".test", church, "domain-id");
  }
  routes.run("domain", "another.test", active, "second-id");
  routes.run("scan", inactive.toLowerCase() + "/owned", inactive, String(Math.floor(Date.now() / 1000) + 120));
  routes.run("scan", indexed + "/owned", indexed, String(Math.floor(Date.now() / 1000) - 1));
  routes.run("scan", negativeCached + "/workflowSnoozed", negativeCached, "positive-hint");
  routes.run("emptyScan", negativeCached + "/workflowSnoozed", negativeCached, String(Math.floor(Date.now() / 1000) + 120));
  seed.close();
  const service = directory(file);
  const store = demoStore();
  const db = new Kysely<unknown>({ dialect: new DemoDialect({ pool: createDemoDirectoryPool(service.execute) }, store, "membership") });
  const doing = new Kysely<unknown>({ dialect: new DemoDialect({ pool: createDemoDirectoryPool(service.execute, "doing") }, store, "doing") });
  registerDemoPool((module) => module === "doing" ? doing : db);
  t.after(async () => {
    await Promise.all([db.destroy(), doing.destroy(), KyselyPool.destroyAll()]);
    await service.close();
    rmSync(temp, { recursive: true, force: true });
  });

  assert.equal(store.sqliteDirectory, true);
  assert.equal(store.allowsRegistrationEngine("mysql"), false);
  assert.deepEqual(await store.placement(inactive), { church: inactive, owned: true, sqlite: true, inactive: true });
  assert.equal(await store.owns("97"), true);
  assert.equal(await store.owns(ironwoodId), true);
  assert.deepEqual(await store.sqliteChurches(true, false, "domainPairs"), [active, indexed]);
  // Bounces and complaints only concern churches approved to send church-written mail.
  service.db.prepare("update churches set emailApprovedDate='2026-12-01 00:00:00' where id in (?, ?, ?, ?)").run(active, inactive, paused, pilotChurch);
  assert.deepEqual(await store.sqliteChurches(false, false, "feedback"), [active]);
  assert.deepEqual(await store.sqliteChurches(false, false, "owned"), ["97", active, indexed, negativeCached, ironwoodId]);
  assert.deepEqual(await store.sqliteChurches(false, false, "workflowSnoozed"), ["97", active, ironwoodId]);
  service.db.prepare("update demoOwnedRoutes set entityId=? where kind='emptyScan' and routeKey=?")
    .run(String(Math.floor(Date.now() / 1000) - 1), negativeCached + "/workflowSnoozed");
  assert.deepEqual(await store.sqliteChurches(false, false, "workflowSnoozed"), ["97", active, negativeCached, ironwoodId]);
  await assert.rejects(store.placement(inactive.toLowerCase()), /noncanonical/i);
  await assert.rejects(store.placement(ironwoodId.toLowerCase()), /noncanonical/i);
  await assert.rejects(store.placement(paused), { statusCode: 503 });
  await assert.rejects(store.placement("missing0000"), /Missing SQLite storage assignment/);
  await assert.rejects(store.placement(pilotChurch), /Internal church/);

  const absent = "NoSuchID815";
  const failure = await store.placement(absent).then(() => assert.fail("expected missing assignment"), error => error);
  assert.equal(await missingPublicChurch(failure, absent), true);
  assert.equal(await missingPublicChurch(failure, "differentID"), false);
  assert.equal(await missingPublicChurch(new Error(failure.message), absent), false);
  // Even an archived or differently cased real church must surface a missing assignment.
  service.db.prepare("insert into churches(id, name) values (?, ?)").run(absent, absent);
  assert.equal(await missingPublicChurch(failure, absent), false);
  service.db.prepare("update churches set id=?, archivedDate=current_timestamp where id=?").run(absent.toLowerCase(), absent);
  assert.equal(await missingPublicChurch(failure, absent), false);
  service.db.prepare("delete from churches where id=?").run(absent.toLowerCase());
  const unavailable = t.mock.method(store, "directory", () => { throw new Error("directory unavailable"); });
  await assert.rejects(missingPublicChurch(failure, absent), /directory unavailable/);
  unavailable.mock.restore();
  await assert.rejects(sql`select * from people`.execute(db), /requires an assigned church/);
  const productionDb = KyselyPool.getDb("membership");
  await withPilotIdentity(pilotUser, async () => {
    const pilot = demoStore();
    assert.equal(pilot.sqliteDirectory, true);
    assert.equal(await pilot.owns(pilotChurch), true);
    assert.notEqual(KyselyPool.getDb("membership"), productionDb);
  });
  assert.equal(KyselyPool.getDb("membership"), productionDb);

  await runWebhookSweep(120000, async () => {
    await runWebhookSweep(120000, async () => assert.fail("Overlapping timer sweep"));
    const row = service.db.prepare("select expiresAt - unixepoch() as ttl from assignmentLocks where lockKey='timer:webhooks'").get();
    assert(Number(row.ttl) > 120);
  });
  await assert.rejects(runWebhookSweep(120000, async () => { throw Error("sweep failed"); }), /sweep failed/);
  assert.equal(service.db.prepare("select * from assignmentLocks where lockKey='timer:webhooks'").get(), undefined);
  service.db.prepare("insert into assignmentLocks values ('timer:webhooks', 'aborted', 0)").run();
  let resumed = false;
  await runWebhookSweep(120000, async () => { resumed = true; });
  assert.equal(resumed, true);

  const repo = new TaskRepo();
  const acquired = await repo.withAssignmentLock(active, "assignment1", async () => {
    assert.equal(await repo.withAssignmentLock(active, "assignment1", async () => "unexpected"), null);
    return repo.withAssignmentLock(active, "assignment2", async () => "acquired");
  });
  assert.equal(acquired, "acquired");
  assert.equal(await repo.withAssignmentLock(active, "assignment1", async () => "released"), "released");
  await assert.rejects(repo.withAssignmentLock(active, "assignment1", async () => { throw Error("action failed"); }), /action failed/);
  assert.equal(await repo.withAssignmentLock(active, "assignment1", async () => "released after failure"), "released after failure");
  service.db.prepare("insert into assignmentLocks values (?, 'expired-owner', unixepoch()-1)").run(`confirmation:${active}:assignment1`);
  assert.equal(await repo.withAssignmentLock(active, "assignment1", async () => "recovered expired lease"), "recovered expired lease");
});
