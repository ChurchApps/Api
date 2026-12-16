import { afterEach, it, mock } from "node:test";
import assert from "node:assert/strict";

const environment = { currentEnvironment: "test" };
mock.module("../../shared/helpers/Environment.js", { exports: { Environment: environment } });
const { handleMigrate } = await import("../migrate-handler.js");
const saved = process.env;
afterEach(() => { process.env = saved; });

for (const stage of ["demo", "Prod"]) {
  it(`leaves ${stage} migrations to the SQLite workers`, async () => {
    process.env = { STAGE: stage, ENVIRONMENT: stage, AWS_REGION: "us-east-2", AWS_LAMBDA_FUNCTION_NAME: "api-" + stage + "-migrate", [stage.toUpperCase() + "_DIRECTORY_SQLITE"]: "1" };
    environment.currentEnvironment = stage.toLowerCase();
    assert.deepEqual(await handleMigrate(), { ok: true, environment: environment.currentEnvironment, modules: [], skipped: "sqlite-directory" });
  });
}
it("refuses stale database settings instead of running migrations", async () => {
  process.env = { MEMBERSHIP_CONNECTION_STRING: "unused" };
  await assert.rejects(handleMigrate(), /not configured/);
});
