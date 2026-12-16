import { Environment } from "../shared/helpers/Environment.js";
import { productionDirectorySqliteEnabled } from "../shared/infrastructure/demo/productionChurchStorage.js";
import { demoDirectorySqliteEnabled } from "../shared/infrastructure/demo/ChurchStore.js";

// SQLite workers run their own ordered schema migrations on opening a file.
export const handleMigrate = async () => {
  if (!productionDirectorySqliteEnabled() && !demoDirectorySqliteEnabled()) throw new Error("SQLite directory is not configured");
  return { ok: true, environment: Environment.currentEnvironment, modules: [] as never[], skipped: "sqlite-directory" };
};
