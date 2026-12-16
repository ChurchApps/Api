// Print fixed error categories and source locations only. Log messages may contain personal data.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { readFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import layout from "../../tools/shared-trial/tenants-v1.json" with { type: "json" };
assert(
  process.env.AWS_REGION === "us-east-2" &&
    process.env.GITHUB_REPOSITORY === "ChurchApps/Api" &&
    process.env.GITHUB_REF === "refs/heads/main" &&
    process.env.DEMO_DIRECTORY_ACTIVE === "1",
);
const aws = (...args) =>
  execFileSync("aws", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 16 * 1024 * 1024 });
const path = join(process.env.RUNNER_TEMP, "demo-directory-inspection.json");
function inspect(sql) {
  aws(
    "lambda",
    "invoke",
    "--function-name",
    "api-demo-directory",
    "--cli-binary-format",
    "raw-in-base64-out",
    "--payload",
    JSON.stringify({ op: "query", module: "membership", sql, args: [] }),
    path,
  );
  const result = JSON.parse(readFileSync(path, "utf8"));
  assert(result.ok);
  return result.rows;
}
const counts = new Map();
// Allow only filenames from this checkout. Never emit arbitrary stack text.
const sources = new Set(
  readdirSync("src", { recursive: true })
    .filter((path) => path.endsWith(".ts"))
    .map((path) => path.split("/").pop().replace(/\.ts$/, "")),
);
for (const name of ["web", "directory", "church-store", "timer15Min", "timerScheduledTasks", "timerWebhooks"]) {
  try {
    const result = JSON.parse(
      aws(
        "logs",
        "filter-log-events",
        "--log-group-name",
        "/aws/lambda/api-demo-" + name,
        "--start-time",
        String(Date.now() - 45 * 60000),
        "--filter-pattern",
        "?ERROR ?Exception ?Error ?SQLITE ?failed",
        "--max-items",
        "200",
        "--output",
        "json",
      ),
    );
    for (const row of result.events) {
      const hits = new Set(
        row.message.match(
          /(?:ChurchRepo|ChurchController|ChurchHelper|RoleHelper|RoleMemberRepo|DemoDirectoryPool|DemoDialect|ChurchStore|SiteRepo|KyselyPool|UserChurchRepo|RoleRepo|RolePermissionRepo|transaction|ownedRoutes)\.[jt]s:\d+(?::\d+)?|(?:SQLITE|DIRECTORY|TRANSACTION)_[A-Z_]{2,35}|ER_DUP_ENTRY|Missing SQLite storage assignment|requires an assigned church|Cannot mix transaction backends|Demo church storage error: (?:create|query|begin|commit)|Missing demo tenant layout|Demo SQLite directory error|PayloadTooLargeException|AccessDeniedException|TypeError|SyntaxError|Task timed out/g,
        ),
      );
      for (const match of row.message.matchAll(/\/([A-Za-z0-9_-]+)\.[jt]s:(\d{1,5}):(\d{1,5})/g)) {
        if (sources.has(match[1])) hits.add(match[1] + ":" + match[2] + ":" + match[3]);
      }
      for (const token of [
        "AbortError",
        "TimeoutError",
        "ECONNRESET",
        "ETIMEDOUT",
        "TooManyRequestsException",
        "socket hang up",
        "relay unavailable",
        "not authorized",
        "Missing SQLite storage assignment",
        "Bound church differs",
        "Unknown demo church storage",
        "AuditLogHelper",
        "audit log",
        "logLogin",
        "client disconnected",
        "Request aborted",
        "unhandledRejection",
        "Unhandled Promise Rejection",
        "LambdaClient",
        "Invalid demo SQLite directory reply",
        "query failed",
        "AccessLogRepo",
        "request timed out",
      ]) {
        if (row.message.toLowerCase().includes(token.toLowerCase())) hits.add(token);
      }
      if (hits.size)
        console.log("Diagnostic", name, new Date(row.timestamp).toISOString(), [...hits].slice(0, 18).join(" "));
      for (const hit of hits) counts.set(name + " " + hit, 1 + (counts.get(name + " " + hit) || 0));
    }
    console.log("Recent diagnostic events", name, result.events.length);
  } catch {
    console.log("No log access for", name);
  }
}
console.log("Error categories", JSON.stringify(Object.fromEntries(counts)));
const rows = inspect("SELECT body FROM directoryLayouts WHERE version=1");
const digest = (data) => createHash("sha256").update(JSON.stringify(data)).digest("hex");
assert(rows.length === 1 && digest(JSON.parse(rows[0].body)) === digest(layout), "Registration layout mismatch");
const [data] = inspect(`SELECT count(*) AS churches,
  SUM(CASE WHEN s.engine='sqlite2' THEN 1 ELSE 0 END) AS assigned,
  SUM(CASE WHEN c.archivedDate IS NULL THEN 1 ELSE 0 END) AS active
  FROM churches c LEFT JOIN demoChurchStorage s ON s.churchId=c.id`);
console.log("Verified registered layout", layout.length, "directory totals", JSON.stringify(data));
const [jobs] = inspect(
  "SELECT COUNT(*) AS total, SUM(CASE WHEN status='failed' THEN 1 ELSE 0 END) AS failed FROM jobRuns WHERE startedAt >= datetime('now','-30 minutes')",
);
console.log("Last 30 minutes of scheduled tasks", JSON.stringify(jobs));
