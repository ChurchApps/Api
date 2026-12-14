const assert = require("node:assert/strict");
const { test } = require("node:test");
const { createHmac } = require("node:crypto");
const { authorize } = require("./prod/pilot/relay.cjs");
test("production bridge accepts only an authenticated, short lived operation on one church", () => {
  const env = { AUTH: "test" };
  const signed = (input, until = 1100) => {
    const body = JSON.stringify({ input, until });
    return {
      body,
      mac: createHmac("sha256", env.AUTH).update(body).digest("hex"),
    };
  };
  const input = { church: "2ZSd14aDYE4", op: "query" };
  assert.deepEqual(authorize(signed(input), env, 1000), input);
  for (const event of [
    signed(input, 900),
    signed(input, 50000),
    signed({ ...input, church: "CHU00000001" }),
    signed({ ...input, op: "drillCreate" }),
    { ...signed(input), mac: "00".repeat(32) },
  ])
    assert.throws(() => authorize(event, env, 1000));
});

test("Ironwood has separate management and web keys and rejects other churches", () => {
  const { authorize } = require("./prod/ironwood/relay.cjs");
  const env = { AUTH: "web", MANAGE: "management" };
  const sign = (op, key, church = "Hchi650pfrH") => {
    const body = JSON.stringify({ input: { church, op }, until: 1100 });
    return { body, mac: createHmac("sha256", key).update(body).digest("hex") };
  };
  for (const op of ["ironImport", "ironFreeze", "ironBackup"]) {
    assert.throws(() => authorize(sign(op, env.AUTH), env, 1000));
    assert.equal(authorize(sign(op, env.MANAGE), env, 1000).op, op);
  }
  assert.throws(() => authorize(sign("query", env.AUTH, "2ZSd14aDYE4"), env, 1000));
  assert.throws(() => authorize(sign("create", env.AUTH), env, 1000));
  assert.equal(authorize(sign("query", env.AUTH), env, 1000).op, "query");
});
