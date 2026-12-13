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
