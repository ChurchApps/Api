import { beforeEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { assertCalledWith, assertObjectContains } from "../../__tests__/assertHelpers.js";

let run = mock.fn();
let status = mock.fn();
let detect = mock.fn();
let baseline = mock.fn();
const env = { currentEnvironment: "test", init: mock.fn() };

mock.module("../../shared/helpers/Environment.js", { exports: { Environment: env } });
mock.module("../../shared/helpers/MigrationRunner.js", {
  exports: {
    MigrationRunner: {
      run: (...args: unknown[]) => run(...args),
      status: (...args: unknown[]) => status(...args),
      detect: (...args: unknown[]) => detect(...args),
      baseline: (...args: unknown[]) => baseline(...args)
    }
  }
});
mock.module("../../shared/helpers/MigrationFiles.js", { exports: { MIGRATION_MODULES: ["membership", "attendance"] } });

const { handleMigrate } = await import("../migrate-handler.js");

describe("handleMigrate", () => {
  beforeEach(() => {
    run = mock.fn();
    status = mock.fn();
    detect = mock.fn();
    baseline = mock.fn();
    env.currentEnvironment = "test";
    mock.method(console, "log", () => undefined);
    mock.method(console, "error", () => undefined);
  });

  it("runs every module in order and reports ok when none failed", async () => {
    run.mock.mockImplementation(async (module: string) => ({ module, applied: module === "attendance" ? ["2026-10-15_session_notes"] : [] }));
    const result = await handleMigrate();
    assert.deepEqual(run.mock.calls.map((c) => c.arguments[0]), ["membership", "attendance"]);
    assert.equal(result.ok, true);
    assert.equal(result.environment, "test");
    assert.deepEqual(result.modules[1].applied, ["2026-10-15_session_notes"]);
  });

  it("keeps going after a failure but reports not ok", async () => {
    run.mock.mockImplementation(async (module: string) =>
      module === "membership" ? { module, applied: [], failed: "2026-10-01_bad", error: "Duplicate column" } : { module, applied: [] });
    const result = await handleMigrate();
    assert.equal(run.mock.callCount(), 2);
    assert.equal(result.ok, false);
  });

  it("treats a refused module (no migration history) as a failure", async () => {
    run.mock.mockImplementation(async (module: string) => ({ module, applied: [], error: "No migration history in this database" }));
    assert.equal((await handleMigrate()).ok, false);
  });

  it("on demo, baselines a history-less module from its detected schema before running", async () => {
    env.currentEnvironment = "demo";
    status.mock.mockImplementation(async (module: string) => ({ module, noHistory: module === "membership" }));
    detect.mock.mockImplementation(async () => ({ module: "membership", migrations: [], suggested: ["2026-04-03_initial_schema"] }));
    baseline.mock.mockImplementation(async (module: string, names: string[]) => ({ module, recorded: names }));
    run.mock.mockImplementation(async (module: string) => ({ module, applied: [] }));
    const result = await handleMigrate({ autoBaseline: true });
    assertCalledWith(baseline, "membership", ["2026-04-03_initial_schema"]);
    assert.equal(baseline.mock.callCount(), 1);
    assertObjectContains(result, { ok: true, baselined: { membership: ["2026-04-03_initial_schema"] } });
  });

  it("reports a module it cannot baseline without failing the deploy", async () => {
    env.currentEnvironment = "demo";
    status.mock.mockImplementation(async () => ({ noHistory: true }));
    detect.mock.mockImplementation(async () => ({
      module: "membership",
      suggested: [],
      blocked: "Partly applied: 2026-10-21_oauth_pkce",
      migrations: [{ name: "2026-10-21_oauth_pkce", state: "partial", checks: 6, failing: ["column oAuthCodes.codeChallenge"] }]
    }));
    run.mock.mockImplementation(async (module: string) => ({ module, applied: [], error: "No migration history in this database" }));
    const result = await handleMigrate({ autoBaseline: true });
    assert.equal(baseline.mock.callCount(), 0);
    assert.equal(result.ok, true);
    assert.match(result.needsBaseline?.membership, /oauth_pkce \(failing: column oAuthCodes.codeChallenge\)/);
  });

  it("still fails when a migration runs and fails on demo", async () => {
    env.currentEnvironment = "demo";
    status.mock.mockImplementation(async () => ({ noHistory: false }));
    run.mock.mockImplementation(async (module: string) => ({ module, applied: [], failed: "2026-12-01_bad", error: "Duplicate column" }));
    assert.equal((await handleMigrate({ autoBaseline: true })).ok, false);
  });

  it("ignores autoBaseline outside demo", async () => {
    env.currentEnvironment = "prod";
    run.mock.mockImplementation(async (module: string) => ({ module, applied: [] }));
    const result = await handleMigrate({ autoBaseline: true });
    assert.equal(status.mock.callCount(), 0);
    assert.equal(baseline.mock.callCount(), 0);
    assert.equal(result.baselined, undefined);
  });
});
