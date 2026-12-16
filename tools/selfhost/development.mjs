// Preload for one-off local tasks. The API must be stopped to take the worker lock.
import assert from "node:assert/strict";
import { resolve } from "node:path";
assert(!process.env.API_SQLITE_HOME && !process.env.API_KEYS_DIR && !process.env.RAILWAY_ENVIRONMENT, "Use a clean development shell");
process.env.API_SQLITE_HOME = resolve(".storage/development");
const storage = await import("./storage.mjs");
const { installLocalDirectory } = await import("../../src/shared/infrastructure/localSQLite.ts");
const { registerLocalWorker } = await import("../../src/shared/infrastructure/demo/ChurchStore.ts");
storage.attach(installLocalDirectory, registerLocalWorker);
