const run = jest.fn();
const status = jest.fn();
const detect = jest.fn();
const baseline = jest.fn();
const env = { currentEnvironment: "test", init: jest.fn() };

jest.mock("../../shared/helpers/Environment.js", () => ({ Environment: env }));
jest.mock("../../shared/helpers/MigrationRunner.js", () => ({
  MigrationRunner: {
    run: (...args: unknown[]) => run(...args),
    status: (...args: unknown[]) => status(...args),
    detect: (...args: unknown[]) => detect(...args),
    baseline: (...args: unknown[]) => baseline(...args)
  }
}));
jest.mock("../../shared/helpers/MigrationFiles.js", () => ({ MIGRATION_MODULES: ["membership", "attendance"] }));

import { handleMigrate } from "../migrate-handler";

describe("handleMigrate", () => {
  beforeEach(() => {
    run.mockReset();
    status.mockReset();
    detect.mockReset();
    baseline.mockReset();
    env.currentEnvironment = "test";
    jest.spyOn(console, "log").mockImplementation(() => undefined);
    jest.spyOn(console, "error").mockImplementation(() => undefined);
  });

  it("runs every module in order and reports ok when none failed", async () => {
    run.mockImplementation(async (module: string) => ({ module, applied: module === "attendance" ? ["2026-10-15_session_notes"] : [] }));
    const result = await handleMigrate();
    expect(run.mock.calls.map((c) => c[0])).toEqual(["membership", "attendance"]);
    expect(result.ok).toBe(true);
    expect(result.environment).toBe("test");
    expect(result.modules[1].applied).toEqual(["2026-10-15_session_notes"]);
  });

  it("keeps going after a failure but reports not ok", async () => {
    run.mockImplementation(async (module: string) =>
      module === "membership" ? { module, applied: [], failed: "2026-10-01_bad", error: "Duplicate column" } : { module, applied: [] });
    const result = await handleMigrate();
    expect(run).toHaveBeenCalledTimes(2);
    expect(result.ok).toBe(false);
  });

  it("treats a refused module (no migration history) as a failure", async () => {
    run.mockImplementation(async (module: string) => ({ module, applied: [], error: "No migration history in this database" }));
    expect((await handleMigrate()).ok).toBe(false);
  });

  it("on demo, baselines a history-less module from its detected schema before running", async () => {
    env.currentEnvironment = "demo";
    status.mockImplementation(async (module: string) => ({ module, noHistory: module === "membership" }));
    detect.mockResolvedValue({ module: "membership", migrations: [], suggested: ["2026-04-03_initial_schema"] });
    baseline.mockImplementation(async (module: string, names: string[]) => ({ module, recorded: names }));
    run.mockImplementation(async (module: string) => ({ module, applied: [] }));
    const result = await handleMigrate({ autoBaseline: true });
    expect(baseline).toHaveBeenCalledWith("membership", ["2026-04-03_initial_schema"]);
    expect(baseline).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ ok: true, baselined: { membership: ["2026-04-03_initial_schema"] } });
  });

  it("reports a module it cannot baseline without failing the deploy", async () => {
    env.currentEnvironment = "demo";
    status.mockResolvedValue({ noHistory: true });
    detect.mockResolvedValue({
      module: "membership",
      suggested: [],
      blocked: "Partly applied: 2026-10-21_oauth_pkce",
      migrations: [{ name: "2026-10-21_oauth_pkce", state: "partial", checks: 6, failing: ["column oAuthCodes.codeChallenge"] }]
    });
    run.mockImplementation(async (module: string) => ({ module, applied: [], error: "No migration history in this database" }));
    const result = await handleMigrate({ autoBaseline: true });
    expect(baseline).not.toHaveBeenCalled();
    expect(result.ok).toBe(true);
    expect(result.needsBaseline?.membership).toMatch(/oauth_pkce \(failing: column oAuthCodes.codeChallenge\)/);
  });

  it("still fails when a migration runs and fails on demo", async () => {
    env.currentEnvironment = "demo";
    status.mockResolvedValue({ noHistory: false });
    run.mockImplementation(async (module: string) => ({ module, applied: [], failed: "2026-12-01_bad", error: "Duplicate column" }));
    expect((await handleMigrate({ autoBaseline: true })).ok).toBe(false);
  });

  it("ignores autoBaseline outside demo", async () => {
    env.currentEnvironment = "prod";
    run.mockImplementation(async (module: string) => ({ module, applied: [] }));
    const result = await handleMigrate({ autoBaseline: true });
    expect(status).not.toHaveBeenCalled();
    expect(baseline).not.toHaveBeenCalled();
    expect(result.baselined).toBeUndefined();
  });
});
