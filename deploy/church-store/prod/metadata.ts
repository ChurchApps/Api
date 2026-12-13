// No church rows or directory writes. Registration's schema reader only queries
// information_schema. Keep production URLs in this process and off the host.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { modules, sharedTable } from "../../../src/shared/infrastructure/demo/ChurchStore.js";
import { getLayout } from "../../../tools/church-store/layout.js";

async function discover() {
  assert(process.env.GITHUB_ACTIONS === "true" && process.env.GITHUB_REF === "refs/heads/main");
  assert(process.env.AWS_REGION === "us-east-2" && process.argv.length === 3);
  const aws = (...args: string[]) =>
    execFileSync("aws", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const fields = ["STAGE", "ENVIRONMENT", ...modules.map((m) => m.toUpperCase() + "_CONNECTION_STRING")];
  const vars = JSON.parse(
    aws(
      "lambda",
      "get-function-configuration",
      "--function-name",
      "api-Prod-web",
      "--query",
      "{" + fields.map((f) => f + ":Environment.Variables." + f).join(",") + "}",
      "--output",
      "json",
    ),
  );
  assert(vars.STAGE === "Prod" && vars.ENVIRONMENT === "Prod");
  for (const module of modules) {
    const name = module.toUpperCase() + "_CONNECTION_STRING";
    const url = aws(
      "ssm",
      "get-parameter",
      "--name",
      "/prod/" + module + "Api/connectionString",
      "--with-decryption",
      "--query",
      "Parameter.Value",
      "--output",
      "text",
    );
    assert(url.startsWith("mysql://") && url === vars[name]);
    process.env[name] = url;
  }
  const layout = (await getLayout()) as { module: string; name: string }[];
  assert(layout.length >= 134 && modules.every((m) => layout.some((t) => t.module === m)));
  assert(layout.every((t) => !sharedTable(t.module, t.name, true)));
  writeFileSync(process.argv[2], JSON.stringify(layout), { flag: "wx", mode: 0o600 });
  console.log("Verified production schema metadata across", layout.length, "tenant tables");
}
discover().catch((err) => {
  console.error(
    "Production schema check failed",
    err.code === "ER_CON_COUNT_ERROR" ? "at session capacity" : "before provisioning",
  );
  process.exitCode = 1;
});
