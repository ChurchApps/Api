import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type express from "express";
import type { ApiGatewayRequest } from "../types.js";

const counts: Record<string, number> = {};
const loginAttempt = {
  loadCount: mock.fn(async (key: string) => counts[key] || 0),
  increment: mock.fn(async (key: string) => { counts[key] = (counts[key] || 0) + 1; })
};
mock.module("../../../../shared/infrastructure/RepoManager.js", { exports: { RepoManager: { getRepos: async () => ({ loginAttempt }) } } });

const { DonationRateLimiter } = await import("../DonationRateLimiter.js");

const req = (xff: string, sourceIp?: string) => {
  const fake: Partial<express.Request> & ApiGatewayRequest = { headers: { "x-forwarded-for": xff }, requestContext: sourceIp ? { identity: { sourceIp } } : undefined };
  return fake as express.Request;
};

beforeEach(() => {
  Object.keys(counts).forEach((k) => delete counts[k]);
  loginAttempt.loadCount.mock.resetCalls();
  loginAttempt.increment.mock.resetCalls();
});

describe("DonationRateLimiter", () => {
  it("keys on the API Gateway source IP, not a spoofable first X-Forwarded-For hop", () => {
    assert.equal(DonationRateLimiter.getClientIp(req("6.6.6.6, 1.2.3.4")), "1.2.3.4");
    assert.equal(DonationRateLimiter.getClientIp(req("6.6.6.6", "9.9.9.9")), "9.9.9.9");
  });

  it("blocks an IP after the hourly limit", async () => {
    for (let i = 0; i < DonationRateLimiter.maxPerIp; i++) assert.equal(await DonationRateLimiter.allow(req("1.2.3.4"), "CHU1"), true);
    assert.equal(await DonationRateLimiter.allow(req("1.2.3.4"), "CHU1"), false);
    assert.equal(await DonationRateLimiter.allow(req("5.6.7.8"), "CHU2"), true);
  });

  it("blocks an IP that keeps getting declined", async () => {
    for (let i = 0; i < DonationRateLimiter.maxDeclinesPerIp; i++) await DonationRateLimiter.recordDecline(req("1.2.3.4"));
    assert.equal(await DonationRateLimiter.allow(req("1.2.3.4"), "CHU1"), false);
  });

  it("caps anonymous attempts per church across IPs", async () => {
    counts["give|church|CHU1"] = DonationRateLimiter.maxPerChurch;
    assert.equal(await DonationRateLimiter.allow(req("1.2.3.4"), "CHU1"), false);
  });

  it("counts a signed-in member by login, so one address can serve a whole church", async () => {
    counts["give|ip|1.2.3.4"] = DonationRateLimiter.maxPerIp;
    assert.equal(await DonationRateLimiter.allow(req("1.2.3.4"), "CHU1", { id: "U1" }), true);
    for (let i = 0; i < DonationRateLimiter.maxDeclinesPerIp; i++) await DonationRateLimiter.recordDecline(req("1.2.3.4"), { id: "U1" });
    assert.equal(await DonationRateLimiter.allow(req("9.9.9.9"), "CHU1", { id: "U1" }), false);
    assert.equal(await DonationRateLimiter.allow(req("1.2.3.4"), "CHU1", { id: "U2" }), true);
  });

  it("fails open when the counter store is down", async () => {
    loginAttempt.loadCount.mock.mockImplementationOnce(async () => { throw new Error("db down"); });
    mock.method(console, "error", () => {});
    assert.equal(await DonationRateLimiter.allow(req("1.2.3.4"), "CHU1"), true);
  });
});
