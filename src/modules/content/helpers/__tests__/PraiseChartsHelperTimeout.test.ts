import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";

mock.module("../../../../shared/helpers/Environment.js", { exports: { Environment: { praiseChartsConsumerKey: "k", praiseChartsConsumerSecret: "s" } } });
mock.module("../../../../shared/infrastructure/index.js", { exports: { RepoManager: { getRepos: mock.fn(async () => ({})) } } });

const { PraiseChartsHelper } = await import("../PraiseChartsHelper.js");

// A PraiseCharts request that never answers, unless its signal aborts it.
function hangingFetch() {
  const controller = new AbortController();
  const caps: number[] = [];
  mock.method(AbortSignal, "timeout", (ms: number) => { caps.push(ms); return controller.signal; });
  mock.method(global, "fetch", (_url: string, init?: RequestInit) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(new DOMException("The operation was aborted due to timeout", "TimeoutError")));
  }));
  return { fire: () => controller.abort(), caps };
}

// Fails the test instead of hanging it when the call has no deadline.
const settles = (p: Promise<unknown>) => Promise.race([
  p.then(() => "resolved", () => "rejected"),
  new Promise((r) => setTimeout(() => r("still hanging"), 200))
]);

const calls: [string, () => Promise<unknown>][] = [
  ["loadRaw", () => PraiseChartsHelper.loadRaw("abc")],
  ["load", () => PraiseChartsHelper.load("abc")],
  ["search", () => PraiseChartsHelper.search("abc")],
  ["loadSongFromCatalog", () => PraiseChartsHelper.loadSongFromCatalog("abc", [])],
  ["loadSongFromLibrary", () => PraiseChartsHelper.loadSongFromLibrary("abc", [], "t", "s")],
  ["searchByCCLI", () => PraiseChartsHelper.searchByCCLI("22025")]
];

describe("PraiseCharts requests have a deadline", () => {
  afterEach(() => mock.restoreAll());

  for (const [name, call] of calls) {
    it(`${name} fails instead of hanging when PraiseCharts does not answer`, async () => {
      const { fire, caps } = hangingFetch();
      const pending = call();
      fire();
      assert.equal(await settles(pending), "rejected");
      assert.deepEqual(caps, [10000]);
    });
  }

  it("returns the first catalog item when PraiseCharts answers", async () => {
    mock.method(global, "fetch", async () => ({ ok: true, json: async () => ({ arrangements: { items: [{ id: "1" }, { id: "2" }] } }) }));
    assert.deepEqual(await PraiseChartsHelper.loadRaw("abc"), { id: "1" });
  });
});
