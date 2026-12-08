import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { assertCalledWith } from "../../../../__tests__/assertHelpers.js";
import { PublicPersonRateLimiter } from "../PublicPersonRateLimiter.js";
import type { Repos } from "../../repositories/Repos.js";

function fakeRepos() {
  const counts: Record<string, number> = {};
  const repos = Object.assign({} as Repos, {
    loginAttempt: {
      loadCount: mock.fn(async (key: string) => counts[key] ?? 0),
      increment: mock.fn(async (key: string) => { counts[key] = (counts[key] ?? 0) + 1; })
    }
  });
  return { repos, counts };
}

describe("PublicPersonRateLimiter", () => {
  it("allows up to maxHits in the window", async () => {
    const { repos } = fakeRepos();
    for (let i = 0; i < PublicPersonRateLimiter.maxHits; i++) {
      assert.equal(await PublicPersonRateLimiter.allow(repos, "1.1.1.1", "c1", "guest-register"), true);
    }
    assert.equal(await PublicPersonRateLimiter.allow(repos, "1.1.1.1", "c1", "guest-register"), false);
  });

  it("isolates buckets and churches", async () => {
    const { repos } = fakeRepos();
    for (let i = 0; i < PublicPersonRateLimiter.maxHits; i++) await PublicPersonRateLimiter.allow(repos, "1.1.1.1", "c1", "guest-register");
    assert.equal(await PublicPersonRateLimiter.allow(repos, "1.1.1.1", "c1", "loadOrCreate"), true);
    assert.equal(await PublicPersonRateLimiter.allow(repos, "1.1.1.1", "c2", "guest-register"), true);
  });

  it("honours a custom ceiling and window", async () => {
    const { repos } = fakeRepos();
    assert.equal(await PublicPersonRateLimiter.allow(repos, "1.1.1.1", "", "register", 1, 3600), true);
    assert.equal(await PublicPersonRateLimiter.allow(repos, "1.1.1.1", "", "register", 1, 3600), false);
    assertCalledWith(repos.loginAttempt.loadCount, "pp|register||1.1.1.1", 3600);
  });

  it("does not throttle loopback (local demo / Playwright)", async () => {
    const { repos } = fakeRepos();
    for (let i = 0; i < PublicPersonRateLimiter.maxHits + 5; i++) {
      assert.equal(await PublicPersonRateLimiter.allow(repos, "127.0.0.1", "c1", "guest-register"), true);
      assert.equal(await PublicPersonRateLimiter.allow(repos, "::ffff:127.0.0.1", "c1", "loadOrCreate"), true);
      assert.equal(await PublicPersonRateLimiter.allow(repos, "127.0.0.2", "c1", "guest-register"), true);
    }
    assert.equal(repos.loginAttempt.loadCount.mock.callCount(), 0);
  });

  it("throttles an empty ip instead of treating it as loopback", async () => {
    const { repos } = fakeRepos();
    for (let i = 0; i < PublicPersonRateLimiter.maxHits; i++) await PublicPersonRateLimiter.allow(repos, "", "c1", "loadOrCreate");
    assert.equal(await PublicPersonRateLimiter.allow(repos, "", "c1", "loadOrCreate"), false);
  });

  it("fails open when the counter store is unavailable", async () => {
    const { repos } = fakeRepos();
    repos.loginAttempt.loadCount.mock.mockImplementation(async () => { throw new Error("db down"); });
    const consoleError = mock.method(console, "error", () => {});
    assert.equal(await PublicPersonRateLimiter.allow(repos, "1.1.1.1", "c1", "guest-register"), true);
    consoleError.mock.restore();
  });
});
