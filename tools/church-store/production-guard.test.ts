// No credentials or live services. Check the actual deployment names and
// compile a new registration against an in-memory MySQL driver.
import "reflect-metadata";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { Kysely, MysqlDialect } from "kysely";
import { KyselyPool } from "../../src/shared/infrastructure/KyselyPool.js";
import { demoStore, registerLocalWorker } from "../../src/shared/infrastructure/demo/ChurchStore.js";
import { runTenantJob } from "../../src/shared/infrastructure/demo/tenantJobs.js";
import { ChurchRepo } from "../../src/modules/membership/repositories/ChurchRepo.js";

test("production Lambda names cannot opt in to demo storage even with demo stage variables", async (t) => {
  const template = JSON.parse(readFileSync(new URL("../../deploy/template.json", import.meta.url), "utf8"));
  const env = { ...process.env };
  t.after(() => {
    for (const key of ["AWS_LAMBDA_FUNCTION_NAME", "STAGE", "ENVIRONMENT", "AWS_REGION"]) {
      if (env[key] === undefined) delete process.env[key];
      else process.env[key] = env[key];
    }
  });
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

import { inPilot, withPilotIdentity, pilotChurch, pilotEnvelope, pilotUser } from "../../src/shared/infrastructure/demo/productionPilot.js";
import { withDemoChurch } from "../../src/shared/infrastructure/demo/ChurchStore.js";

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
