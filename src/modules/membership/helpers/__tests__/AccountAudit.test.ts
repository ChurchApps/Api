import assert from "node:assert/strict";
import { mock, test } from "node:test";
import type { Repos } from "../../repositories/Repos.js";

let sqlite = true;
mock.module("../../../../shared/infrastructure/demo/ChurchStore.js", { exports: { demoStore: () => sqlite ? { sqliteDirectory: true } : undefined } });
const { AuditLogHelper } = await import("../AuditLogHelper.js");

test("account events without a church keep sensitive data out of logs and church databases", async t => {
  const env = process.env;
  process.env = { ...env, ENCRYPTION_KEY: "test-only-key" };
  t.after(() => { process.env = env; sqlite = true; });
  const events = t.mock.method(console, "info", () => {});
  const create = mock.fn(async () => {});
  const repos = { auditLog: { create } } as unknown as Repos;
  await AuditLogHelper.logLogin(repos, "", "private-id", false, "192.0.2.50", { email: "private@example.org" });
  await AuditLogHelper.log(repos, "0", "private-id", "security", "password_reset", "user", "secret-id", { token: "secret-token" });
  assert.equal(create.mock.callCount(), 0);
  assert.equal(events.mock.callCount(), 2);
  const entries = JSON.stringify(events.mock.calls.map(c => c.arguments));
  assert.match(entries, /login_failed/);
  assert.match(entries, /password_reset/);
  assert.match(entries, /[0-9a-f]{64}/);
  assert.doesNotMatch(entries, /private|secret|192\.0\.2|test-only-key/);
  await AuditLogHelper.logLogin(repos, "mychurch", "user", true, "192.0.2.1");
  sqlite = false;
  await AuditLogHelper.logLogin(repos, "", "user", false, "192.0.2.2");
  assert.equal(create.mock.callCount(), 2);
});
