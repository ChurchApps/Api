// Never use a live church database to build the synthetic rehearsal layout.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { modules, sharedTable } from "../../../src/shared/infrastructure/demo/ChurchStore.js";
import { getLayout } from "../../../tools/church-store/layout.js";

async function discover() {
  assert(process.env.GITHUB_ACTIONS === "true" && process.env.GITHUB_REF === "refs/heads/main");
  assert(!process.env.AWS_ACCESS_KEY_ID && !process.env.AWS_SECRET_ACCESS_KEY && process.argv.length === 3);
  for (const module of modules) {
    assert(
      process.env[module.toUpperCase() + "_CONNECTION_STRING"] ===
        "mysql://root:scratch@127.0.0.1:13306/" + module + "_sqvalprodprep",
    );
  }
  const layout = (await getLayout()) as { module: string; name: string }[];
  assert(layout.length >= 134 && modules.every((m) => layout.some((t) => t.module === m)));
  assert(layout.every((t) => !sharedTable(t.module, t.name, true)));
  writeFileSync(process.argv[2], JSON.stringify(layout), { flag: "wx", mode: 0o600 });
  console.log("Built isolated rehearsal layout across", layout.length, "tenant tables");
}
await discover();
