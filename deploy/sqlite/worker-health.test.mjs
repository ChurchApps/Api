import assert from "node:assert/strict";
import { test } from "node:test";
import { check } from "./worker-health.mjs";
import life from "../church-store/lifecycle.cjs";

test("require a pinned release, correct phase, secure backups and a healthy scheduler", () => {
  const release = "a".repeat(40);
  const stats = { mode: "on-access", enabled: true, active: false, checked: 10, upgraded: 8, current: 2, deferred: 0, retries: 1,
    failed: 1, remaining: 16, passes: 0, unresolved: 0, persistent: 0 };
  const good = { release, ok: true, engine: "sqlite", mtls: true, rollingBackups: true, indexPhase: "all",
    schemaVersion: life.schemaMigrations.at(-1).version, schemaMaintenance: stats };
  assert.equal(check(good), release);
  assert.equal(check(good,"all",release).upgraded,8);
  check({ ...good, indexPhase:"canary", schemaMaintenance: { ...stats, enabled:false } }, "canary", release);
  for (const bad of [{ schemaMaintenance: { ...stats, mode: undefined } }, { mtls: false }, { release: "b".repeat(40) }, { rollingBackups: false }, { schemaVersion: 2 },
    { schemaMaintenance: { ...stats, persistent: 1 } }, { schemaMaintenance: { ...stats, enabled: false } },
    { schemaMaintenance: { ...stats, upgraded: "test" } }]) assert.throws(() => check({ ...good, ...bad }, "all", release));
});
