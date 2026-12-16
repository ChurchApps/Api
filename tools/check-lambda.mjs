// Load the deployed entry points outside the source tree with only the runtime layer.
import { cpSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";

const root = mkdtempSync(join(tmpdir(), "api-lambda-check-"));
try {
  const { Resources } = JSON.parse(readFileSync("deploy/template.json", "utf8"));
  const functions = Object.values(Resources).filter(r => r.Type === "AWS::Lambda::Function");
  assert.equal(functions.length, 9);
  for (const name of ["dist", "package.json", "lambda.js", "lambda-authorizer.js", "config", "reports"]) {
    cpSync(name, join(root, name), { recursive: true });
  }
  symlinkSync(realpathSync("layer/nodejs/node_modules"), join(root, "node_modules"), "dir");
  for (const { Properties: { Handler } } of functions) {
    const [file, name] = Handler.split(".");
    const handlers = await import(pathToFileURL(join(root, file + ".js")));
    assert.equal(typeof handlers[name], "function", Handler);
  }
  console.log("Verified all nine packaged Lambda handlers using only the production layer");
} finally {
  rmSync(root, { recursive: true, force: true });
}
