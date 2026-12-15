import assert from "node:assert/strict";
import { test } from "node:test";
import { demoStore, registerDemoPool } from "../ChurchStore.js";

// Anonymous device enrollment (FreePlay pairing) has no church. Outside any church scope the
// store must place it in MySQL rather than return the empty scope.
test("production store places a missing church in MySQL outside any church scope", async (t) => {
  const state = {
    AWS_REGION: "us-east-2",
    STAGE: "Prod",
    ENVIRONMENT: "Prod",
    AWS_LAMBDA_FUNCTION_NAME: "api-Prod-web",
    CHURCH_STORE_REGISTRATIONS: "1"
  };
  const old = { ...process.env };
  t.after(() => {
    for (const key of Object.keys(state)) {
      if (old[key] === undefined) delete process.env[key];
      else process.env[key] = old[key];
    }
  });
  Object.assign(process.env, state);
  registerDemoPool(() => { throw new Error("no database lookup expected"); });

  const store = demoStore();
  assert.ok(store);
  for (const church of [undefined, "", "0"] as unknown as string[]) {
    assert.deepEqual(await store.placement(church), { church, sqlite: false, owned: false });
    assert.equal(await store.owns(church), false);
    assert.equal(await store.assigned(church), false);
  }
});
