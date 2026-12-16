// Resolve the same production route as the API. Only write a purpose-specific
// key to the caller's private scratch directory, never a JWT or a signing root.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { signingSlot, storageAuth, storageRelay } from "../../src/shared/infrastructure/demo/storageSigning.ts";
import { requireSafe, signingAws } from "./signing.mjs";

const [dir, fn, action] = process.argv.slice(2);
const kind = fn?.replace(/^api-Prod-/, "");
requireSafe(["church-store", "church-pilot", "ironwood-store"].includes(kind), "Unknown church relay");
const env = signingAws("lambda", "get-function-configuration", "--function-name", "api-Prod-web").Environment.Variables;
const slot = signingSlot(env);
requireSafe(slot === "legacy" || action === "audit", "Legacy provisioning is disabled on a signed deployment");
const name = storageRelay(kind, kind === "church-store" ? ":4" : ":1", env);
const key = storageAuth(kind, env);
if (slot !== "legacy") {
  const cfg = signingAws("lambda", "get-function-configuration", "--function-name", name);
  const active = cfg.Environment.Variables;
  const pinned = signingAws("lambda", "get-function-configuration", "--function-name", fn + (kind === "church-store" ? ":4" : ":1")).Environment.Variables;
  requireSafe(cfg.State === "Active" && active.WORKER_IP === pinned.WORKER_IP && active.TLS === pinned.TLS && active.AUTH === key,
    "Signed relay route or credentials changed");
}
writeFileSync(join(dir, "auth"), key, { mode: 0o600 });
writeFileSync(join(dir, "target"), name, { mode: 0o600 });
