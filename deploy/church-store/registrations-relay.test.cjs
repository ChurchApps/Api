const assert = require("node:assert/strict");
const { createHmac } = require("node:crypto");
const { test } = require("node:test");
const { authorize, handler } = require("./prod/registrations/relay.cjs");

const now = 100000;
const env = { AUTH: createHmac("sha256", "test JWT key").update("api-Prod-church-store/v1").digest("hex") };
const create = { op: "create", church: "CHU00000001" };

function sign(input, until = now + 25000) {
  const body = JSON.stringify({ input, until });
  return { body, mac: createHmac("sha256", env.AUTH).update(body).digest("hex") };
}

test("signed requests can provision and access multiple registration churches", () => {
  assert.deepEqual(authorize(sign(create), env, now), create);
  for (const church of ["CHU00000001", "CHU00000002"]) {
    for (const op of ["begin", "commit", "rollback", "query"]) {
      const input = { op, church };
      assert.deepEqual(authorize(sign(input), env, now), input);
    }
  }
});

test("relay rejects reserved churches, management operations and caller-supplied layouts", () => {
  for (const church of ["Hchi650pfrH", "hchi650pfrh", "2ZSd14aDYE4", "../0/000001", "short", 10000000001]) {
    assert.throws(() => authorize(sign({ ...create, church }), env, now));
  }
  for (const op of ["ironBackup", "ironFreeze", "ironImport", "drillCreate", "drillBackup", "drillFreeze", "restore"]) {
    assert.throws(() => authorize(sign({ ...create, op }), env, now));
  }
  for (const extra of [{ layout: [] }, { layout: null }, { tx: "unexpected" }]) {
    assert.throws(() => authorize(sign({ ...create, ...extra }), env, now));
  }
});

test("only the audit request can use the health operation", () => {
  const health = { op: "health", church: "REGCHECK001" };
  assert.deepEqual(authorize(sign(health), env, now), health);
  assert.throws(() => authorize(sign({ ...health, church: create.church }), env, now));
  assert.throws(() => authorize(sign({ ...create, church: health.church }), env, now));
});

test("signed envelopes must be fresh and authenticated over their exact bytes", async () => {
  for (const until of [now - 1, now, now + 30001, String(now + 25000), now + 25000.5]) {
    assert.throws(() => authorize(sign(create, until), env, now));
  }
  const valid = sign(create);
  for (const mac of ["", "0".repeat(64), valid.mac + "z", valid.mac + "ff"]) {
    assert.throws(() => authorize({ ...valid, mac }, env, now));
  }
  assert.throws(() => authorize({ ...valid, body: valid.body + " " }, env, now));
  assert.deepEqual(await handler(null), { ok: false, code: "STORE_REJECTED" });
});

test("existing eight-character churches can be accessed without accepting short new registrations", () => {
  const church = "Old12345";
  for (const op of ["begin", "commit", "rollback", "query"])
    assert.deepEqual(authorize(sign({ op, church }), env, now), { op, church });
  assert.throws(() => authorize(sign({ op: "create", church }), env, now));
  for (const id of ["Old1234", "../12345", "Old123456", "Old1234567"])
    assert.throws(() => authorize(sign({ op: "query", church: id }), env, now));
});

test("legacy numeric church IDs are strings and never valid for new registrations", () => {
  for (const op of ["query", "begin", "commit", "rollback"]) {
    for (const church of ["1", "12", "123"]) {
      const input = { op, church };
      assert.deepEqual(authorize(sign(input), env, now), input);
      assert.throws(() => authorize(sign({ ...create, church }), env, now));
    }
    for (const church of [12, " 12", "12 ", "01", "0", "00", "12/", "ab", "..", "1230"]) {
      assert.throws(() => authorize(sign({op, church}), env, now));
    }
  }
});
