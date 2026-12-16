// Manual demo-only integration check. Synthetic input and read-only database verification.
import { checkApps, exerciseOwnership } from "../../tools/church-store/apps.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createConnection } from "mysql2/promise";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

assert.equal(process.env.GITHUB_ACTIONS, "true");
assert.equal(process.env.GITHUB_REF, "refs/heads/main");
assert.equal(process.env.AWS_REGION, "us-east-2");
assert.match(process.env.GITHUB_RUN_ID, /^\d+$/);
const aws = (...args) => execFileSync("aws", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const root = mkdtempSync(join(tmpdir(), "demo-verify-"));
const connections = new Map();
const directory = process.argv[2] === "--directory";
function sharedConnection() {
  return {
    async execute(sql, args = []) {
      const output = join(root, "directory.json");
      aws(
        "lambda",
        "invoke",
        "--function-name",
        "api-demo-directory",
        "--cli-binary-format",
        "raw-in-base64-out",
        "--payload",
        JSON.stringify({ op: "query", module: "membership", sql, args }),
        output,
      );
      const reply = JSON.parse(readFileSync(output, "utf8"));
      assert.ok(reply.ok, "Directory query failed");
      return [reply.rows ?? { affectedRows: reply.changes }];
    },
    query(sql) {
      return this.execute(sql);
    },
  };
}

async function db(module) {
  if (directory) {
    assert.equal(module, "membership");
    return sharedConnection();
  }
  if (!connections.has(module)) {
    const url = aws(
      "ssm",
      "get-parameter",
      "--name",
      "/demo/" + module + "Api/connectionString",
      "--with-decryption",
      "--query",
      "Parameter.Value",
      "--output",
      "text",
    );
    connections.set(module, await createConnection(url));
  }
  return connections.get(module);
}
const original = "CHU00000001";
const prefix = "SQLite demo check " + process.env.GITHUB_RUN_ID + " " + process.env.GITHUB_RUN_ATTEMPT;
async function request(path, jwt, data, method) {
  const res = await fetch("https://api.demo.churchapps.org" + path, {
    redirect: "error",
    signal: AbortSignal.timeout(30000),
    method: method || (data ? "POST" : "GET"),
    headers: { "content-type": "application/json", ...(jwt ? { Authorization: "Bearer " + jwt } : {}) },
    body: data ? JSON.stringify(data) : undefined,
  });
  if (!res.ok) throw Error("Unexpected HTTP " + res.status + " for " + path.split("?")[0]);
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}
async function login() {
  // Public fixture account used by the demo browser suites.
  return request("/membership/users/login", null, {
    email: "demo@b1.church",
    password: "password",
    appName: "B1Admin",
  });
}
async function registry(id) {
  const [rows] = await (await db("membership")).execute("select engine from demoChurchStorage where churchId=?", [id]);
  return rows[0]?.engine;
}
function tenantQuery(data) {
  const outfile = join(root, "response.json");
  aws(
    "lambda",
    "invoke",
    "--function-name",
    "api-demo-church-store",
    "--cli-binary-format",
    "raw-in-base64-out",
    "--payload",
    JSON.stringify(data),
    outfile,
  );
  const result = JSON.parse(readFileSync(outfile, "utf8"));
  return result;
}
function auditCount(church, user) {
  assert.match(church, /^[A-Za-z0-9_-]{11}$/);
  assert(user);
  const result = tenantQuery({
    op: "query",
    church,
    module: "membership",
    sql: "select count(*) as n from auditLogs where churchId=? and userId=? and action='login_success'",
    args: [church, user],
  });
  assert(result.ok && result.church === church && Number.isInteger(result.rows[0].n));
  return result.rows[0].n;
}
async function verify(id, module, table) {
  if (!directory) {
    const [rows] = await (await db(module)).execute("select count(*) as n from `" + table + "` where churchId=?", [id]);
    assert.equal(Number(rows[0].n), 0, "unexpected MySQL data in " + module + "." + table);
  }
  const data = {
    op: "query",
    church: id,
    module,
    sql: "select count(*) as n from `" + table + "` where churchId=?",
    args: [id],
  };
  const result = tenantQuery(data);
  assert.ok(
    result.ok && result.church === id && result.rows[0].n > 0,
    "missing SQLite data in " + module + "." + table,
  );
  console.log("Verified SQLite only for " + module + "." + table);
}

let created;
try {
  assert.equal((await request("/health")).environment, "demo");
  const loginStart = performance.now();
  const initial = await login();
  console.log("Demo login completed in %d ms", Math.round(performance.now() - loginStart));
  assert(!initial.unavailableChurchIds?.length, "Login skipped an unavailable church");
  const originalJwt = initial.userChurches.find((c) => c.church.id === original)?.jwt;
  assert.ok(originalJwt, "Missing demo login");
  assert.equal(await registry(original), directory ? "sqlite2" : undefined);
  const before = await request("/attendance/services", originalJwt);
  if (directory) {
    assert.ok(before.length > 0, "Missing original demo services");
    const first = initial.userChurches[0].church.id;
    const count = auditCount(first, initial.user.id);
    const subsequent = await login();
    assert(subsequent.user.id === initial.user.id && subsequent.userChurches[0].church.id === first);
    assert(auditCount(first, initial.user.id) > count, "Missing sign-in audit");
    console.log("Verified a fresh successful sign-in audit in the selected church");

    await verify(original, "membership", "people");
    await verify(original, "attendance", "services");
  } else {
    const [oldRows] = await (
      await db("attendance")
    ).execute("select id from services where churchId=? and removed=0", [original]);
    assert.ok(
      oldRows.length > 0 && oldRows.every((row) => before.some((s) => s.id === row.id)),
      "Existing church must read MySQL services",
    );
  }
  assert.ok(Array.isArray(await request("/membership/personfields", originalJwt)));
  console.log("Verified existing church and person fields");
  const church = await request("/membership/churches/add", originalJwt, {
    name: prefix,
    address1: "1 Demo Way",
    city: "Example",
    state: "TX",
    zip: "75001",
    country: "US",
    appName: "B1Admin",
  });
  assert.match(church.id, /^[A-Za-z0-9_-]{11}$/);
  assert.ok(church.name === prefix && church.id !== original);
  created = church.id;
  const [policy] = await (await db("membership")).query("SELECT newChurchEngine FROM demoStorageSettings WHERE id=1");
  const engine = await registry(created);
  assert(
    ["sqlite", "sqlite2"].includes(engine) && engine === policy[0].newChurchEngine,
    "Registration did not follow admission policy",
  );
  console.log("Verified new church assignment");
  const selected = await request("/membership/churches/select", originalJwt, { churchId: created });
  assert.ok(selected.jwt && selected.church.id === created);
  assert.ok(Array.isArray(await request("/membership/personfields", selected.jwt)));
  await request("/membership/customizations/active", selected.jwt);
  await request("/doing/plans/presenter", selected.jwt);
  console.log("Verified SQLite person fields and dashboard endpoints");
  const post = (path, data) => request(path, selected.jwt, [data]);
  const [service] = await post("/attendance/services", { name: prefix });
  await post("/attendance/servicetimes", { name: "9 AM", serviceId: service.id });
  const tree = await request("/attendance/servicetimes/public/" + created);
  assert.ok(tree.some((s) => s.serviceId === service.id && s.serviceName === prefix));
  console.log("Verified public church lookup");
  const [group] = await post("/membership/groups", { name: prefix, categoryName: "Example", trackAttendance: true });
  const [form] = await post("/membership/forms", { name: prefix, contentType: "form", restricted: false });
  const [question] = await post("/membership/questions", {
    formId: form.id,
    title: prefix,
    fieldType: "Text",
    sort: 1,
    required: false,
  });
  const questions = await request("/membership/questions/unrestricted?formId=" + form.id);
  assert.ok(questions.some((q) => q.id === question.id && q.title === prefix));
  console.log("Verified public form lookup without a church token");
  for (const key of ["attendanceTrend", "donationDashboardQuarterly"]) {
    await request("/reporting/reports/" + key + "/run?startDate=2025-01-01&endDate=2026-12-31", selected.jwt);
  }
  console.log("Verified attendance and giving reports");
  await post("/doing/planTypes", { name: prefix, ministryId: group.id });
  await post("/giving/funds", { name: prefix, taxDeductible: true });
  await post("/messaging/emailTemplates", { name: prefix, subject: "Example", htmlContent: "<p>Example</p>" });
  await post("/content/pages", {
    name: prefix,
    title: prefix,
    url: "/example",
    layout: "headerFooter",
    published: false,
  });
  for (const [module, table] of [
    ["membership", "people"],
    ["membership", "groups"],
    ["membership", "forms"],
    ["membership", "questions"],
    ["attendance", "services"],
    ["attendance", "serviceTimes"],
    ["doing", "planTypes"],
    ["giving", "funds"],
    ["messaging", "emailTemplates"],
    ["content", "pages"],
  ])
    await verify(created, module, table);
  const again = (await login()).userChurches.find((c) => c.church.id === created);
  assert.ok(again?.person?.id && again.jwt);
  assert.equal(selected.person?.id, again.person.id, "Registration and re-login must resolve the same person");
  const [existing, fresh] = await Promise.all([
    request("/attendance/services", originalJwt),
    request("/attendance/services", again.jwt),
  ]);
  assert.ok(!existing.some((s) => s.id === service.id) && fresh.length === 1 && fresh[0].id === service.id);
  console.log("Verified re-login and separate simultaneous reads");
  if (directory) {
    for (const churchId of [original, created, original]) {
      const start = performance.now();
      const refreshed = await request("/membership/users/login", null, {
        jwt: initial.user.jwt,
        churchMode: "selected",
        churchId,
        appName: "B1Admin",
      });
      console.log("Selected church refresh completed in %d ms", Math.round(performance.now() - start));
      const active = refreshed.userChurches.filter((uc) => uc.jwt);
      assert.equal(active.length, 1);
      assert.equal(active[0].church.id, churchId);
      assert.equal(active[0].person.id, churchId === created ? again.person.id : initial.userChurches.find((uc) => uc.church.id === original).person.id);
      const other = refreshed.userChurches.find((uc) => uc.church.id === (churchId === created ? original : created));
      assert(other?.deferred && !other.jwt && !other.apis.length);
      const services = await request("/attendance/services", active[0].jwt);
      assert.equal(services.some((s) => s.id === service.id), churchId === created);
    }
    console.log("Verified selected login, switching and separate access");
  }
  if (engine === "sqlite2") {
    await exerciseOwnership(request, again);
    await checkApps(request, again);
    await checkApps(
      request,
      initial.userChurches.find((c) => c.church.id === original),
    );
    for (const table of ["roles", "roleMembers", "rolePermissions", "sites", "webhooks"]) {
      await verify(created, "membership", table);
    }
    await verify(created, "messaging", "devices");
  }
  if (!directory) {
    const [jobs] = await (
      await db("membership")
    ).execute(
      "SELECT status,durationMs FROM jobRuns WHERE jobName='scheduledNotifications' AND startedAt >= UTC_TIMESTAMP() - INTERVAL 5 MINUTE ORDER BY startedAt DESC LIMIT 3",
    );
    console.log(
      "Recent scheduled notification runs",
      jobs.map(({ status, durationMs }) => ({ status, durationMs })),
    );
    assert(jobs.length && jobs[0].status === "success", "No recent successful scheduled notification sweep");
  }
} catch (err) {
  console.error(
    err instanceof Error && (/^Unexpected HTTP/.test(err.message) || err.name === "AssertionError")
      ? err.message.slice(0, 140)
      : "Demo verification error " + (err.code || err.name),
  );
  process.exitCode = 1;
} finally {
  if (created) {
    const [result] = await (
      await db("membership")
    ).execute("update churches set archivedDate=NOW() where id=? and name=? and archivedDate is null", [
      created,
      prefix,
    ]);
    assert.equal(result.affectedRows, 1);
    console.log("Archived the synthetic test church");
  }
  await Promise.all([...connections.values()].map((c) => c.end()));
  rmSync(root, { recursive: true, force: true });
}
