import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";

const counts = new Map<string, number>();
mock.module("../../../../shared/infrastructure/RepoManager.js", {
  exports: {
    RepoManager: {
      getRepos: async () => ({
        loginAttempt: {
          loadCount: async (key: string) => counts.get(key) || 0,
          increment: async (key: string) => { counts.set(key, (counts.get(key) || 0) + 1); }
        }
      })
    }
  }
});

const { DevicePairRateLimiter } = await import("../DevicePairRateLimiter.js");

describe("DevicePairRateLimiter", () => {
  beforeEach(() => counts.clear());

  it("stops a user after maxPerUser attempts", async () => {
    for (let i = 0; i < DevicePairRateLimiter.maxPerUser; i++) assert.equal(await DevicePairRateLimiter.consume("u1", "c1"), true);
    assert.equal(await DevicePairRateLimiter.consume("u1", "c1"), false);
  });

  it("stops a church after maxPerChurch attempts across its users", async () => {
    for (let i = 0; i < DevicePairRateLimiter.maxPerChurch; i++) assert.equal(await DevicePairRateLimiter.consume("u" + (i % 3), "c1"), true);
    assert.equal(await DevicePairRateLimiter.consume("uNew", "c1"), false);
    assert.equal(await DevicePairRateLimiter.consume("uNew", "c2"), true);
  });
});
