import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { assertCalledWith } from "../../../../__tests__/assertHelpers.js";
import { LoginRateLimiter } from "../LoginRateLimiter.js";
import type express from "express";
import type { Repos } from "../../repositories/Repos.js";

function fakeRepos(counts: Record<string, number> = {}) {
  const incremented: string[] = [];
  const cleared: string[][] = [];
  const repos = Object.assign({} as Repos, {
    loginAttempt: {
      exceedsLimit: mock.fn(async (buckets: { key: string; max: number }[]) => buckets.some(({ key, max }) => (counts[key] ?? 0) >= max)),
      increment: mock.fn(async (key: string) => { incremented.push(key); }),
      clear: mock.fn(async (keys: string[]) => { cleared.push(keys); })
    }
  });
  return { repos, incremented, cleared };
}

const ACCOUNT_KEY = "account|a@b.c";
const ACCOUNT_IP_KEY = "acctip|a@b.c|1.1.1.1";
const IP_KEY = "ip|1.1.1.1";

describe("LoginRateLimiter.allow", () => {
  it("allows an attempt while both buckets are under their limits", async () => {
    const { repos } = fakeRepos({ [ACCOUNT_KEY]: LoginRateLimiter.maxPerAccount - 1, [IP_KEY]: LoginRateLimiter.maxPerIp - 1 });
    assert.equal(await LoginRateLimiter.allow(repos, "1.1.1.1", "a@b.c"), true);
  });

  it("blocks once the account+ip bucket hits its limit", async () => {
    const { repos } = fakeRepos({ [ACCOUNT_IP_KEY]: LoginRateLimiter.maxPerAccountIp });
    assert.equal(await LoginRateLimiter.allow(repos, "1.1.1.1", "a@b.c"), false);
  });

  it("does not lock the account out for a different ip when one attacker ip exhausts its account bucket", async () => {
    const { repos } = fakeRepos({ [ACCOUNT_IP_KEY]: LoginRateLimiter.maxPerAccountIp, [ACCOUNT_KEY]: LoginRateLimiter.maxPerAccountIp });
    assert.equal(await LoginRateLimiter.allow(repos, "2.2.2.2", "a@b.c"), true);
  });

  it("still blocks a distributed run once the looser pure-account ceiling is hit", async () => {
    const { repos } = fakeRepos({ [ACCOUNT_KEY]: LoginRateLimiter.maxPerAccount });
    assert.equal(await LoginRateLimiter.allow(repos, "2.2.2.2", "a@b.c"), false);
  });

  it("applies a stricter account ceiling when asked (reset codes)", async () => {
    const { repos } = fakeRepos({ "account|verify:a@b.c": LoginRateLimiter.maxPerAccountStrict });
    assert.equal(await LoginRateLimiter.allow(repos, "2.2.2.2", "verify:a@b.c"), true);
    assert.equal(await LoginRateLimiter.allow(repos, "2.2.2.2", "verify:a@b.c", LoginRateLimiter.maxPerAccountStrict), false);
  });

  it("treats an empty ip as its own bucket, not loopback", async () => {
    const { repos } = fakeRepos({ "ip|unknown": LoginRateLimiter.maxPerIp });
    assert.equal(await LoginRateLimiter.allow(repos, "", "someone@b.c"), false);
  });

  it("blocks a spray across accounts once the ip bucket hits its limit", async () => {
    const { repos } = fakeRepos({ [IP_KEY]: LoginRateLimiter.maxPerIp });
    assert.equal(await LoginRateLimiter.allow(repos, "1.1.1.1", "someone-else@b.c"), false);
  });

  it("checks only the ip bucket when no account can be named", async () => {
    const { repos } = fakeRepos();
    assert.equal(await LoginRateLimiter.allow(repos, "1.1.1.1", ""), true);
    assert.equal(repos.loginAttempt.exceedsLimit.mock.callCount(), 1);
    assertCalledWith(repos.loginAttempt.exceedsLimit, [{ key: IP_KEY, max: LoginRateLimiter.maxPerIp }], LoginRateLimiter.windowSeconds);
  });

  it("fails open when the counter store is unavailable", async () => {
    const { repos } = fakeRepos();
    repos.loginAttempt.exceedsLimit.mock.mockImplementation(async () => { throw new Error("db down"); });
    const consoleError = mock.method(console, "error", () => {});
    assert.equal(await LoginRateLimiter.allow(repos, "1.1.1.1", "a@b.c"), true);
    consoleError.mock.restore();
  });

  it("does not apply the ip bucket on loopback (local demo / Playwright)", async () => {
    const { repos } = fakeRepos({ "ip|127.0.0.1": LoginRateLimiter.maxPerIp });
    assert.equal(await LoginRateLimiter.allow(repos, "127.0.0.1", "a@b.c"), true);
    assertCalledWith(repos.loginAttempt.exceedsLimit, [
      { key: "acctip|a@b.c|127.0.0.1", max: LoginRateLimiter.maxPerAccountIp },
      { key: ACCOUNT_KEY, max: LoginRateLimiter.maxPerAccount }
    ], LoginRateLimiter.windowSeconds);
  });
});

describe("LoginRateLimiter counters", () => {
  it("records a failure against every bucket", async () => {
    const { repos, incremented } = fakeRepos();
    await LoginRateLimiter.recordFailure(repos, "1.1.1.1", "a@b.c");
    assert.deepEqual(incremented, [ACCOUNT_IP_KEY, ACCOUNT_KEY, IP_KEY]);
  });

  it("records a loopback failure against the account buckets only", async () => {
    const { repos, incremented } = fakeRepos();
    await LoginRateLimiter.recordFailure(repos, "127.0.0.1", "a@b.c");
    assert.deepEqual(incremented, ["acctip|a@b.c|127.0.0.1", ACCOUNT_KEY]);
  });

  it("clears the account buckets on success but leaves the ip bucket standing", async () => {
    const { repos, cleared } = fakeRepos();
    await LoginRateLimiter.clearFailures(repos, "a@b.c", "1.1.1.1");
    assert.deepEqual(cleared, [[ACCOUNT_IP_KEY, ACCOUNT_KEY]]);
  });

  it("swallows counter-store errors instead of failing the request", async () => {
    const { repos } = fakeRepos();
    repos.loginAttempt.increment.mock.mockImplementation(async () => { throw new Error("db down"); });
    const consoleError = mock.method(console, "error", () => {});
    assert.equal(await LoginRateLimiter.recordFailure(repos, "1.1.1.1", "a@b.c"), undefined);
    consoleError.mock.restore();
  });
});

describe("LoginRateLimiter.getClientIp", () => {
  it("prefers the API Gateway source ip over any header", () => {
    const req = Object.assign({} as express.Request, {
      headers: { "x-forwarded-for": "9.9.9.9" },
      apiGateway: { event: { requestContext: { identity: { sourceIp: "5.5.5.5" } } } }
    });
    assert.equal(LoginRateLimiter.getClientIp(req), "5.5.5.5");
  });

  it("reads the http api source ip shape too", () => {
    const req = Object.assign({} as express.Request, { headers: {}, requestContext: { http: { sourceIp: "5.5.5.5" } } });
    assert.equal(LoginRateLimiter.getClientIp(req), "5.5.5.5");
  });

  it("uses the last x-forwarded-for hop, so a spoofed header cannot reset the counter", () => {
    const req = Object.assign({} as express.Request, { headers: { "x-forwarded-for": "1.2.3.4, 203.0.113.7" } });
    assert.equal(LoginRateLimiter.getClientIp(req), "203.0.113.7");
  });

  it("falls back to the socket address when there is no proxy header", () => {
    const req = Object.assign({} as express.Request, { headers: {}, socket: { remoteAddress: "127.0.0.1" } });
    assert.equal(LoginRateLimiter.getClientIp(req), "127.0.0.1");
  });
});
