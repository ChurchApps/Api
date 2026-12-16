import { demoTenantLayout } from "../../src/shared/infrastructure/demo/demoTenantLayout.js";
// GitHub demo environment only. Do not serialize credentials into the worker bundle.
import { strict as assert } from "node:assert";
import { writeFileSync } from "node:fs";
import { getLayout } from "./layout.js";

assert.equal(process.env.GITHUB_ACTIONS, "true");
assert.equal(process.env.GITHUB_REF, "refs/heads/main");
assert.equal(process.env.AWS_REGION, "us-east-2");
assert.equal(process.argv.length, 3);
const layout = demoTenantLayout(await getLayout());
writeFileSync(process.argv[2], JSON.stringify(layout), { flag: "wx", mode: 0o600 });
console.log("Using stored demo tenant schema for", layout.length, "tables");
