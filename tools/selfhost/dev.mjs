// Standalone local development uses its own data, separate from self-hosting.
import "reflect-metadata";
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import lifecycle from "../../deploy/church-store/lifecycle.cjs";

const [operation, port] = process.argv.slice(2);
assert([undefined, "--init-only", "--seed", "--reset-demo", "--fixture"].includes(operation));
const fixture = operation === "--fixture";
assert(!process.env.AWS_EXECUTION_ENV && !process.env.AWS_LAMBDA_FUNCTION_NAME && !process.env.RAILWAY_ENVIRONMENT);
assert(!process.env.API_SQLITE_HOME && !process.env.API_KEYS_DIR, "Run development in a clean shell");
const home = fixture ? mkdtempSync(join(tmpdir(), "browser-sqlite-")) : resolve(".storage/development");
if (fixture) {
  assert(Number.isInteger(Number(port)) && Number(port) >= 1024 && Number(port) <= 65535);
  process.env.PORT = port;
  process.env.DISPOSABLE_SQLITE_FIXTURE = home;
  process.on("exit", () => rmSync(home, { recursive: true, force: true }));
}
if (operation === "--reset-demo" && existsSync(home)) {
  assert(lstatSync(home).isDirectory() && lstatSync(join(home, "churches")).isDirectory());
  const lock = lifecycle.lockStore(join(home, "churches"));
  try {
    const previous = home + ".previous-" + Date.now();
    renameSync(home, previous);
    console.log("Previous local development data saved at", previous);
  } finally {
    lock.close();
  }
}
process.env.API_SQLITE_HOME = home;
const storage = await import("./storage.mjs");
if (fixture || operation === "--seed" || operation === "--reset-demo") {
  const { seed } = await import("./seed.mjs");
  // Browser suites use reset-demo as well as disposable fixture servers.
  await seed(storage, { fixture: fixture || operation === "--reset-demo" });
  // Demo sign-in has to carry church-0 server admin for migrations and MFA resets.
  if (fixture || operation === "--reset-demo") {
    const { execFileSync } = await import("node:child_process");
    execFileSync(process.execPath, ["tools/selfhost/grant-admin.mjs", "USR00000001", "demo@b1.church"]);
  }
}
if (!fixture && operation) {
  console.log("Local SQLite storage ready", home);
  process.exit(0);
}
const { installLocalDirectory } = await import("../../src/shared/infrastructure/localSQLite.ts");
const { registerLocalWorker } = await import("../../src/shared/infrastructure/demo/ChurchStore.ts");
storage.attach(installLocalDirectory, registerLocalWorker);
const { startServer } = await import("../../src/index.ts");
await startServer("127.0.0.1");
if (fixture) console.log("Local SQLite fixture ready", port);
