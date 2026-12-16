import { demoTenantLayout } from "../../src/shared/infrastructure/demo/demoTenantLayout.js";
// GitHub demo environment only. Do not serialize credentials into the worker bundle.
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { modules } from "../../src/shared/infrastructure/demo/ChurchStore.js";
import { getLayout } from "./layout.js";

assert.equal(process.env.GITHUB_ACTIONS, "true");
assert.equal(process.env.GITHUB_REF, "refs/heads/main");
assert.equal(process.env.AWS_REGION, "us-east-2");
assert.equal(process.argv.length, 3);
if (process.env.DEMO_DIRECTORY_ACTIVE === "1") {
  const { default: baseline } = await import("../shared-trial/tenants-v1.json", { with: { type: "json" } });
  const layout = demoTenantLayout(baseline);
  writeFileSync(process.argv[2], JSON.stringify(layout), { flag: "wx", mode: 0o600 });
  console.log("Using stored demo tenant schema for", layout.length, "tables");
  process.exit(0);
}
for (const name of modules) {
  process.env[name.toUpperCase() + "_CONNECTION_STRING"] = execFileSync(
    "aws",
    [
      "ssm",
      "get-parameter",
      "--name",
      "/demo/" + name + "Api/connectionString",
      "--with-decryption",
      "--query",
      "Parameter.Value",
      "--output",
      "text",
    ],
    { encoding: "utf8" },
  ).trim();
}
try {
  const layout = await getLayout();
  writeFileSync(process.argv[2], JSON.stringify(layout), { flag: "wx", mode: 0o600 });
  console.log("Read demo schema for", layout.length, "tenant tables");
} catch {
  throw new Error("Could not export the demo schema");
}
