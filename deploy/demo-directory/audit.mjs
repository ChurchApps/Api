import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
assert(
  process.env.GITHUB_ACTIONS === "true" &&
    process.env.GITHUB_REPOSITORY === "ChurchApps/Api" &&
    process.env.GITHUB_REF === "refs/heads/main" &&
    process.env.AWS_REGION === "us-east-2",
);
const aws = (...args) =>
  JSON.parse(execFileSync("aws", [...args, "--output", "json"], { encoding: "utf8" }).trim() || "{}");
const names = aws(
  "cloudformation",
  "list-stack-resources",
  "--stack-name",
  "api-demo",
  "--query",
  "StackResourceSummaries[?ResourceType=='AWS::Lambda::Function'].PhysicalResourceId",
);
assert(names.length === 9 && names.every((x) => /^api-demo-\w+$/.test(x)));
for (const name of names) {
  const cfg = aws("lambda", "get-function-configuration", "--function-name", name);
  const env = cfg.Environment.Variables;
  assert(env.STAGE === "demo" && env.ENVIRONMENT === "demo");
  assert(env.DEMO_DIRECTORY_SQLITE === "1" && !Object.keys(env).some((k) => k.endsWith("_CONNECTION_STRING")));
  const slots = aws("lambda", "get-function-concurrency", "--function-name", name);
  console.log(
    "Handler",
    name,
    "timeout",
    cfg.Timeout,
    "directory",
    "SQLite",
    "connections",
    Object.keys(env).filter((x) => x.endsWith("_CONNECTION_STRING")).length,
    "reserved",
    slots.ReservedConcurrentExecutions ?? "none",
  );
}
