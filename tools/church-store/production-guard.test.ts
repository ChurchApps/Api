// No credentials or live services. Check the actual deployment names and
// compile a new registration against an in-memory MySQL driver.
import "reflect-metadata";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { Kysely, MysqlDialect, sql } from "kysely";
import { KyselyPool } from "../../src/shared/infrastructure/KyselyPool.js";
import { demoStore, readAcrossChurches, registerLocalWorker, withDemoChurch } from "../../src/shared/infrastructure/demo/ChurchStore.js";
import { DemoDialect } from "../../src/shared/infrastructure/demo/DemoDialect.js";
import { discoverIronwood, ironwoodId, ironwoodRuntime } from "../../src/shared/infrastructure/demo/ironwood.js";
import { findOwnedRoute } from "../../src/shared/infrastructure/demo/ownedRoutes.js";
import { productionChurchEnvelope, productionChurchStorageEnabled } from "../../src/shared/infrastructure/demo/productionChurchStorage.js";
import { inPilot, withPilotIdentity, pilotChurch, pilotEnvelope, pilotUser } from "../../src/shared/infrastructure/demo/productionPilot.js";
import { withDemoOwner } from "../../src/shared/infrastructure/demo/PublicRouting.js";
import { runOwnedTenantJob, runTenantJob } from "../../src/shared/infrastructure/demo/tenantJobs.js";
import { ChurchRepo } from "../../src/modules/membership/repositories/ChurchRepo.js";
import { loadOwnedRoleChurches } from "../../src/modules/membership/repositories/RoleMemberRepo.js";

test("production Lambda names cannot opt in to demo storage even with demo stage variables", async (t) => {
  const template = JSON.parse(readFileSync(new URL("../../deploy/template.json", import.meta.url), "utf8"));
  const env = { ...process.env };
  t.after(() => {
    for (const key of ["AWS_LAMBDA_FUNCTION_NAME", "STAGE", "ENVIRONMENT", "AWS_REGION", "CHURCH_STORE_REGISTRATIONS"]) {
      if (env[key] === undefined) delete process.env[key];
      else process.env[key] = env[key];
    }
  });
  delete process.env.CHURCH_STORE_REGISTRATIONS;
  process.env.AWS_REGION = "us-east-2";
  let checks = 0;
  for (const key of Object.keys(template.Resources)) {
    const resource = template.Resources[key];
    if (resource.Type !== "AWS::Lambda::Function") continue;
    const vars = resource.Properties.Environment.Variables;
    assert.equal(vars.ENVIRONMENT.Ref, "Stage");
    assert.equal(vars.STAGE.Ref, "Stage");
    process.env.AWS_LAMBDA_FUNCTION_NAME = resource.Properties.FunctionName["Fn::Sub"].replace("${Stage}", "Prod");
    assert.match(process.env.AWS_LAMBDA_FUNCTION_NAME!, /^api-Prod-/);
    for (const stage of ["Prod", "prod", "demo"]) {
      process.env.STAGE = process.env.ENVIRONMENT = stage;
      assert.equal(demoStore(), undefined);
      assert.throws(
        () =>
          registerLocalWorker(async () => {
            throw Error("unexpected worker");
          }),
        /fresh dev/,
      );
      let calls = 0;
      await runTenantJob(async () => ++calls);
      assert.equal(calls, 1);
      checks++;
    }
  }
  assert(checks >= 27);
  process.env.AWS_LAMBDA_FUNCTION_NAME = "api-Prod-web";
  process.env.STAGE = process.env.ENVIRONMENT = "Prod";
  const calls: string[] = [];
  const pool = {
    getConnection(done: Function) {
      done(null, {
        query(sql: string, _params: unknown[], cb: Function) {
          calls.push(sql);
          cb(null, { affectedRows: 1, insertId: 0 });
        },
        release() {},
      });
    },
    end(done: Function) {
      done();
    },
  };
  const db = new Kysely({
    dialect: new MysqlDialect({ pool } as unknown as ConstructorParameters<typeof MysqlDialect>[0]),
  });
  try {
    await KyselyPool.withDatabases(new Map([["membership", db]]), () =>
      new ChurchRepo().save({ name: "offline smoke" }),
    );
    assert.equal(calls.length, 1);
    assert.match(calls[0], /^insert into `churches`/i);
  } finally {
    await db.destroy();
  }
});

test("only the verified pilot identity on the production web handler can use the one church", async (t) => {
  const original = process.env;
  process.env = { ...original, AWS_REGION: "us-east-2", STAGE: "Prod", ENVIRONMENT: "Prod", JWT_SECRET: "test-only" };
  t.after(() => { process.env = original; });
  for (const name of ["api-Prod-timer", "api-demo-web", "api-Prod-socket"]) {
    process.env.AWS_LAMBDA_FUNCTION_NAME = name;
    assert.equal(withPilotIdentity(pilotUser, inPilot), false);
  }
  process.env.AWS_LAMBDA_FUNCTION_NAME = "api-Prod-web";
  assert.throws(() => withDemoChurch(pilotChurch, async () => null));
  assert.throws(() => pilotEnvelope({church:pilotChurch, op:"query"}));
  await Promise.all([
    withPilotIdentity(pilotUser, async () => {
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(inPilot(), true);
      const store = demoStore()!;
      assert.equal(await store.owns(pilotChurch), true);
      assert.equal(await store.assigned("CHU00000001"), false);
      assert.deepEqual(await store.ownedChurches(), [pilotChurch]);
      assert.throws(() => pilotEnvelope({church:pilotChurch, op:"create"}));
      assert.throws(() => pilotEnvelope({church:"CHU00000001", op:"query"}));
      assert.match(pilotEnvelope({church:pilotChurch, op:"query"}).mac,/^[0-9a-f]{64}$/);
      await assert.rejects(new ChurchRepo().save({ name: "blocked" }), /disabled/);
    }),
    withPilotIdentity("USR00000001", async () => {
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(demoStore(), undefined);
    })
  ]);
  assert.equal(demoStore(), undefined);
});

test("production registration and routing use the assignment directory and isolate the pilot", async (t) => {
  const original = process.env;
  process.env = { ...original, AWS_REGION: "us-east-2", STAGE: "Prod", ENVIRONMENT: "Prod", JWT_SECRET: "test-only", CHURCH_STORE_REGISTRATIONS: "1" };
  t.after(() => { process.env = original; });

  const template = JSON.parse(readFileSync(new URL("../../deploy/template.json", import.meta.url), "utf8"));
  let allowed = 0;
  for (const resource of Object.values(template.Resources) as { Type: string; Properties: { FunctionName: { "Fn::Sub": string } } }[]) {
    if (resource.Type !== "AWS::Lambda::Function") continue;
    process.env.AWS_LAMBDA_FUNCTION_NAME = resource.Properties.FunctionName["Fn::Sub"].replace("${Stage}", "Prod");
    assert.equal(productionChurchStorageEnabled(), ironwoodRuntime());
    if (productionChurchStorageEnabled()) allowed++;
    process.env.AWS_REGION = "us-east-1";
    assert.equal(productionChurchStorageEnabled(), false);
    process.env.AWS_REGION = "us-east-2";
  }
  assert.equal(allowed, 7);
  process.env.AWS_LAMBDA_FUNCTION_NAME = "api-Prod-web";
  const store = demoStore()!;
  assert.equal(discoverIronwood(demoStore), store);
  await withPilotIdentity(pilotUser, async () => {
    assert.notEqual(demoStore(), store);
    assert.equal(await demoStore()!.owns(pilotChurch), true);
    assert.equal(productionChurchStorageEnabled(), false);
  });
  let sleeping = false;
  const live = "Sqlite00001";
  const paused = "Sqlite00002";
  const legacy = "Mysql000001";
  const assignment = new Map([[live, "sqlite2"], [paused, "paused"], [ironwoodId, "sqlite2"], [pilotChurch, "sqlite2"]]);
  const operations: string[] = [];
  let policy = "mysql";
  const pool = {
    getConnection(done: Function) {
      done(null, {
        query(statement: string, args: string[], cb: Function) {
          if (statement.includes("demoStorageSettings")) return cb(null, [{ newChurchEngine: policy }]);
          if (statement.includes("demoPublicOwners")) return cb(null, [{ churchId: args[1] === "pilot" ? pilotChurch : live, engine: "sqlite2" }]);
          if (statement.includes("FROM demoOwnedRoutes r")) return cb(null, [live, pilotChurch].map(churchId => ({ churchId })));
          if (statement.includes("FROM demoOwnedRoutes WHERE")) return cb(null, [{ churchId: pilotChurch, entityId: "test" }]);
          if (statement.includes("COLLATE ascii_general_ci")) {
            const rows = [...assignment].filter(([church]) => church.toLowerCase() === args[0].toLowerCase());
            return cb(null, rows.map(([churchId, engine]) => ({ churchId, engine, inactive: sleeping && churchId === live })));
          }
          if (statement.includes("delete from demoOwnedRoutes")) {
            assert.equal(args[0], live);
            sleeping = false;
            return cb(null, { affectedRows: 1 });
          }
          if (statement.includes("from demoChurchStorage")) {
            if (sleeping && statement.includes("a.kind='scan'")) return cb(null, [{ churchId: ironwoodId }]);
            return cb(null, [...assignment].filter(([, engine]) => engine === "sqlite2").map(([churchId]) => ({ churchId })));
          }
          if (statement.includes("insert into demoChurchStorage")) {
            operations.push("publish assignment");
            assignment.set(args[0], args[1]);
          } else if (statement.includes("insert into `churches`")) operations.push("publish church");
          else if (statement.includes("from people")) return cb(null, [{ id: "mysql" }]);
          cb(null, { affectedRows: 1, insertId: 0 });
        },
        release() {}
      });
    },
    end(done: Function) { done(); }
  };
  const db = new Kysely({ dialect: new DemoDialect({ pool } as unknown as ConstructorParameters<typeof MysqlDialect>[0], store, "membership") });
  t.after(() => db.destroy());
  const call = t.mock.method(store, "call", async (input) => {
    operations.push(input.op);
    return { church: input.church, ok: true, id: "transaction", rows: [{ id: input.church }] };
  });

  await KyselyPool.withDatabases(new Map([["membership", db]]), async () => {
    assert.equal(await store.owns(legacy), false);
    assert.equal(await store.owns(live), true);
    assert.equal(await store.owns(ironwoodId), true);
    await assert.rejects(store.owns(paused), { statusCode: 503 });
    await assert.rejects(store.owns(live.toLowerCase()), /Noncanonical/);
    await assert.rejects(store.owns(` ${live}`), /Noncanonical/);
    await assert.rejects(store.owns(pilotChurch), /Internal church/);
    await assert.rejects(findOwnedRoute("apiKey", "pilot"), /Internal church/);
    assert.deepEqual(await loadOwnedRoleChurches("USR00000001"), [live]);
    const query = (church: string) => sql`select id from people where churchId=${church}`.execute(db);
    assert.deepEqual((await query(legacy)).rows, [{ id: "mysql" }]);
    assert.deepEqual((await query(live)).rows, [{ id: live }]);
    await assert.rejects(store.run("0", () => query(pilotChurch)), /Internal church/);
    await assert.rejects(withDemoOwner("form", "pilot", async () => null), /Internal church/);
    await withDemoOwner("form", "public", async (church) => {
      assert.equal(church, live);
      assert.equal(store.current()?.owned, true);
    });
    await assert.rejects(withDemoChurch(live, () => query(legacy)), /differs/);
    const current = async () => store.current()?.church;
    assert.deepEqual(await readAcrossChurches(current), ["0", live, ironwoodId]);
    for (const run of [runTenantJob, runOwnedTenantJob]) {
      const visited: string[] = [];
      await run(async () => { visited.push(store.current()?.church || "0"); });
      assert.deepEqual(visited.sort(), ["0", live, ironwoodId].sort());
    }
    operations.length = 0;
    call.mock.resetCalls();
    sleeping = true;
    await withDemoChurch(live, () => query(live));
    assert.equal(sleeping, true);
    assert.deepEqual(await store.sqliteChurches(false, false, "dailyEmails"), [ironwoodId]);
    assert.deepEqual(await store.sqliteChurches(false, false, "futureJob"), [live, ironwoodId]);
    await withDemoChurch(live, () => sql`update people set removed=0 where churchId=${live}`.execute(db));
    assert.equal(sleeping, false);
    assert.deepEqual(await store.sqliteChurches(false, false, "dailyEmails"), [live, ironwoodId]);
    operations.length = 0;
    call.mock.resetCalls();
    const existing = await new ChurchRepo().save({ name: "MySQL" });
    assert.equal(await store.assigned(existing.id), false);
    assert.deepEqual(operations, ["publish church"]);
    assert.equal(call.mock.callCount(), 0);
    policy = "sqlite";
    await assert.rejects(new ChurchRepo().save({ name: "Invalid" }), /registration policy/);
    policy = "sqlite2";
    operations.length = 0;
    const created = await new ChurchRepo().save({ name: "SQLite" }, async (church) => {
      assert.equal(store.current()?.church, church);
      assert.equal(store.current()?.owned, true);
      assert.equal(assignment.has(church), false);
      operations.push("seed owner");
    });
    assert.deepEqual(operations, ["create", "begin", "seed owner", "commit", "publish church", "publish assignment"]);
    assert.deepEqual(call.mock.calls[0].arguments[0], { op: "create", church: created.id });
    assert.equal(await store.owns(created.id), true);
    operations.length = 0;
    call.mock.mockImplementationOnce(async (request) => {
      assert.equal(request.op, "create");
      policy = "mysql";
      return { ok: true, church: request.church, id: "transaction", rows: [] };
    });
    await assert.rejects(new ChurchRepo().save({ name: "Paused during provisioning" }), /policy changed/);
    assert.deepEqual(operations, []);
  });

  const input = { church: live, op: "create" };
  const { body, mac } = productionChurchEnvelope(input);
  assert.deepEqual(JSON.parse(body).input, input);
  assert(JSON.parse(body).until > Date.now());
  const key = createHmac("sha256", "test-only").update("api-Prod-church-store/v1").digest("hex");
  assert.equal(mac, createHmac("sha256", key).update(body).digest("hex"));
  for (const church of [pilotChurch, ironwoodId]) assert.throws(() => productionChurchEnvelope({ ...input, church }), /Outside production/);
  assert.throws(() => productionChurchEnvelope({ ...input, layout: [] }), /Outside production/);
});
