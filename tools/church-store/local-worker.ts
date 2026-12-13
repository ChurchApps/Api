// Preload the same tenant worker in a disposable development API. Reproduce the
// bridge's JSON wire format and report failed SQL shapes without logging values.
import { createRequire } from "node:module";
import { isAbsolute } from "node:path";
import { strict as assert } from "node:assert";
import { modules, registerLocalWorker } from "../../src/shared/infrastructure/demo/ChurchStore.js";

for (const name of modules) {
  const url = new URL(process.env[name.toUpperCase() + "_CONNECTION_STRING"]!);
  assert(["localhost", "127.0.0.1"].includes(url.hostname) && url.pathname.startsWith("/" + name + "_"));
}
assert(isAbsolute(process.env.STORE_DIR || ""));
const { execute, startMaintenance } = createRequire(import.meta.url)("../../deploy/church-store/store.cjs");
startMaintenance();
registerLocalWorker(async (input) => {
  try {
    return JSON.parse(JSON.stringify(await execute(JSON.parse(JSON.stringify(input)))));
  } catch (e) {
    const err = e as { message: string; errcode: number };
    const sql = input.sql?.replace(/'(?:''|[^'])*'/g, "?").replace(/\s+/g, " ");
    console.warn("SQLite rejected", input.module, err.message, sql);
    return {
      ok: false,
      church: input.church,
      code: [1555, 2067].includes(err.errcode) ? "ER_DUP_ENTRY" : "SQLITE_ERROR",
    };
  }
});
