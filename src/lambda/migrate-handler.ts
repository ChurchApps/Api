import { Environment } from "../shared/helpers/Environment.js";
import { MigrationRunner, type ModuleMigrationRun } from "../shared/helpers/MigrationRunner.js";
import { MIGRATION_MODULES } from "../shared/helpers/MigrationFiles.js";

export interface MigrateResult {
  ok: boolean;
  environment: string;
  modules: ModuleMigrationRun[];
  /** Per module, migrations recorded as already applied by autoBaseline. */
  baselined?: Record<string, string[]>;
}

export interface MigrateOptions {
  /**
   * Demo only: a module with no migration history is baselined from its live schema first
   * (the same detect/baseline as Server Admin, taking its suggestion as-is), then run.
   * Ignored in every other environment, where a person reviews the baseline.
   */
  autoBaseline?: boolean;
}

/**
 * Apply every pending migration in every module. The deploy workflows invoke this function
 * right after `serverless deploy`, because the production databases only accept connections
 * from inside the VPC the Lambda runs in - a GitHub runner cannot reach them.
 *
 * Same runner and the same kysely_migration table as Server Admin and `yarn migrate`.
 * `ok` is false when any module failed or was refused (no migration history), so the
 * workflow fails the deploy instead of leaving the schema behind the code.
 */
export const handleMigrate = async (options: MigrateOptions = {}): Promise<MigrateResult> => {
  const autoBaseline = options.autoBaseline === true && Environment.currentEnvironment === "demo";
  const modules: ModuleMigrationRun[] = [];
  const baselined: Record<string, string[]> = {};
  for (const moduleName of MIGRATION_MODULES) {
    if (autoBaseline && (await MigrationRunner.status(moduleName)).noHistory) {
      const found = await MigrationRunner.detect(moduleName);
      if (!found.error && !found.blocked) {
        const result = await MigrationRunner.baseline(moduleName, found.suggested);
        if (result.recorded.length) baselined[moduleName] = result.recorded;
        console.log(`[migrate] ${moduleName}: baselined ${result.recorded.length} migration(s)${result.error ? ` - ${result.error}` : ""}`);
      } else console.error(`[migrate] ${moduleName}: cannot baseline - ${found.error || found.blocked}`);
    }
    const run = await MigrationRunner.run(moduleName);
    modules.push(run);
    if (run.applied.length) console.log(`[migrate] ${moduleName}: applied ${run.applied.join(", ")}`);
    else if (!run.error) console.log(`[migrate] ${moduleName}: up to date`);
    if (run.error) console.error(`[migrate] ${moduleName}: ${run.failed ? `${run.failed} failed - ` : ""}${run.error}`);
  }
  return { ok: modules.every((m) => !m.error), environment: Environment.currentEnvironment, modules, ...(autoBaseline ? { baselined } : {}) };
};
