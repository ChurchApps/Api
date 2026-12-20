import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";

const churches = ["a", "b", "c", "d", "e", "f"];
const visited: string[] = [];
const store = {
  sqliteDirectory: true,
  sqliteChurches: async () => churches,
  scanHasNoWork: async () => false,
  current: () => ({ sqlite: true })
};

mock.module("../ChurchStore.js", { exports: { demoStore: () => store, withDemoChurch: async (church: string, fn: () => Promise<unknown>) => { visited.push(church); return fn(); } } });
mock.module("../productionChurchStorage.js", { exports: { productionDirectorySqliteEnabled: () => false } });
mock.module("../ownedRoutes.js", { exports: { withActiveOwnedChurch: async () => undefined } });

const { resumeOrder, runTenantJob, withScanDeadline } = await import("../tenantJobs.js");

describe("resumeOrder", () => {
  it("starts after the saved church and wraps around", () => {
    assert.deepEqual(resumeOrder(churches, "c"), ["d", "e", "f", "a", "b", "c"]);
  });

  it("keeps the order with no cursor or a cursor past the end", () => {
    assert.deepEqual(resumeOrder(churches, ""), churches);
    assert.deepEqual(resumeOrder(churches, "z"), churches);
  });

  it("resumes at the next church when the saved one has gone", () => {
    assert.deepEqual(resumeOrder(["a", "c", "e"], "b"), ["c", "e", "a"]);
  });
});

describe("runTenantJob under a deadline", () => {
  it("visits every church without a deadline", async () => {
    visited.length = 0;
    await runTenantJob(async () => undefined, false, "scheduledNotifications");
    assert.deepEqual([...visited].sort(), churches);
  });

  it("starts no more churches once the deadline has passed", async () => {
    visited.length = 0;
    const warn = mock.method(console, "warn", () => undefined);
    await withScanDeadline(Date.now() - 1, () => runTenantJob(async () => undefined, false, "scheduledNotifications"));
    assert.deepEqual(visited, []);
    assert.equal(warn.mock.callCount(), 1);
    warn.mock.restore();
  });
});
