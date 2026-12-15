import { runLoad } from "./load.mjs";
import assert from "node:assert/strict";
import { sourceConfig } from "./copy.mjs";
assert(["local", "demo"].includes(process.argv[2]));
const demo = process.argv[2] === "demo";
const config = demo
  ? { host: "127.0.0.1", user: "root", password: "scratch", port: 13306 }
  : sourceConfig("membership", false);
const report = await runLoad(config);
for (const result of report.results) console.log("Load", JSON.stringify(result));
assert(report.results.every((r) => r.errors === 0));
console.log("Verified committed writes per backend and restored SQLite backup", report.verifiedWrites);
