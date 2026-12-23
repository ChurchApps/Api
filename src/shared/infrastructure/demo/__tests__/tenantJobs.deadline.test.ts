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

const { continuePass, resumeOrder, runTenantJob, withScanDeadline } = await import("../tenantJobs.js");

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

describe("continuePass", () => {
  it("starts a new event where an unfinished earlier pass stopped", () => {
    const saved = { id: "mon", start: "", last: "c", done: false };
    assert.deepEqual(continuePass(churches, saved, "tue")?.churches, ["d", "e", "f", "a", "b", "c"]);
    assert.deepEqual(continuePass(churches, { ...saved, done: true }, "tue")?.churches, churches);
  });

  it("gives a retry only the churches its event has not visited", () => {
    assert.deepEqual(continuePass(churches, { id: "mon", start: "c", last: "e", done: false }, "mon")?.churches, ["f", "a", "b", "c"]);
    assert.equal(continuePass(churches, { id: "mon", start: "c", last: "c", done: true }, "mon"), undefined);
  });

  it("keeps its place when the last visited church has dropped out of the list", () => {
    assert.deepEqual(continuePass(churches, { id: "mon", start: "", last: "bb", done: false }, "mon")?.churches, ["c", "d", "e", "f"]);
    assert.deepEqual(continuePass(["a", "b", "f"], { id: "mon", start: "c", last: "e", done: false }, "mon")?.churches, ["f", "a", "b"]);
  });

  it("finishes the part after wrapping round", () => {
    assert.deepEqual(continuePass(churches, { id: "mon", start: "c", last: "a", done: false }, "mon")?.churches, ["b", "c"]);
    assert.deepEqual(continuePass(churches, { id: "mon", start: "c", last: "", done: false }, "mon")?.churches, ["d", "e", "f", "a", "b", "c"]);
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
