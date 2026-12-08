import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";

mock.module("../index.js", { exports: { Environment: { mauticUrl: "https://mautic.test", mauticUser: "u", mauticPassword: "p" } } });

const { MauticHelper } = await import("../MauticHelper.js");

// Production: during the 2026-10-28 Mautic outage every failed contact lookup logged
// "Mautic /api/contacts?search=<address>&limit=1 failed: 500", writing contact emails to CloudWatch.
describe("MauticHelper request errors", () => {
  beforeEach(() => {
    // Jest's useFakeTimers({ advanceTimers: true }) ran the fake clock at real speed, so the retry delays still elapsed in
    // real time; node's mock.timers can't advance on its own, so this uses the real timers, which behave the same.
    global.fetch = mock.fn(async () => ({ ok: false, status: 500, text: async () => "Internal Server Error" }) as Response) as typeof fetch;
  });

  it("keeps the search query (the contact's email) out of the error message", async () => {
    const errors: string[] = [];
    const spy = mock.method(console, "error", (...args: unknown[]) => { errors.push(args.map((a) => String(a instanceof Error ? a.message : a)).join(" ")); });
    await MauticHelper.createAndUpdate("demo@example.com", "Demo", "User", { tags: ["b1"] });
    spy.mock.restore();
    assert.ok(errors.join("\n").includes("Mautic /api/contacts failed: 500"));
    assert.ok(!errors.join("\n").includes("example.com"));
  });
});
