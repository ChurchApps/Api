import assert from "node:assert/strict";
import mysql from "mysql2/promise";
import { sourceConfig } from "../../tools/shared-trial/copy.mjs";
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
  if (process.argv[2] === "handlers")
    assert(env.DEMO_DIRECTORY_SQLITE === "1" && !Object.keys(env).some((k) => k.endsWith("_CONNECTION_STRING")));
  const slots = aws("lambda", "get-function-concurrency", "--function-name", name);
  console.log(
    "Handler",
    name,
    "timeout",
    cfg.Timeout,
    "directory",
    env.DEMO_DIRECTORY_SQLITE === "1" ? "SQLite" : "MySQL",
    "connections",
    Object.keys(env).filter((x) => x.endsWith("_CONNECTION_STRING")).length,
    "reserved",
    slots.ReservedConcurrentExecutions ?? "none",
  );
}
if (process.argv[2] === "handlers") process.exit(0);
const db = await mysql.createConnection(sourceConfig("membership", true));
try {
  await db.query("START TRANSACTION READ ONLY");
  for (const sql of [
    "SELECT c.archivedDate is not null AS archived,COALESCE(s.engine,'mysql') AS engine,COUNT(*) n FROM churches c LEFT JOIN demoChurchStorage s on s.churchId=c.id GROUP BY 1,2",
    "SELECT s.engine, COUNT(*) orphans FROM demoChurchStorage s LEFT JOIN churches c ON c.id=s.churchId WHERE c.id IS NULL GROUP BY 1",
    "SELECT CHAR_LENGTH(id) AS idLength,COUNT(*) n FROM churches GROUP BY 1",
    "SELECT newChurchEngine FROM demoStorageSettings WHERE id=1",
  ])
    console.log("Inventory", JSON.stringify((await db.query(sql))[0]));
  await db.rollback();
} finally {
  await db.end();
}
