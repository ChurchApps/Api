import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import jwt from "jsonwebtoken";
import type express from "express";

mock.module("../../../../shared/helpers/Environment.js", { exports: { Environment: { jwtSecret: "test-secret" } } });

const { Environment } = await import("../../../../shared/helpers/Environment.js");
const { PublicChurchContext } = await import("../PublicChurchContext.js");

const req = (over: Partial<express.Request> = {}) => ({ headers: {}, body: {}, ...over }) as express.Request;

describe("PublicChurchContext", () => {
  it("reads churchId from a church JWT", () => {
    const token = jwt.sign({ churchId: "c1", id: "u1" }, Environment.jwtSecret);
    assert.equal(PublicChurchContext.churchIdFromAuth(req({ headers: { authorization: "Bearer " + token } })), "c1");
  });

  it("ignores a user JWT with no churchId", () => {
    const token = jwt.sign({ id: "u1", email: "a@b.com" }, Environment.jwtSecret);
    assert.equal(PublicChurchContext.churchIdFromAuth(req({ headers: { authorization: "Bearer " + token } })), null);
  });

  it("ignores a forged JWT", () => {
    const otherAlg = jwt.sign({ churchId: "c1" }, Environment.jwtSecret, { algorithm: "HS512" });
    assert.equal(PublicChurchContext.churchIdFromAuth(req({ headers: { authorization: "Bearer " + otherAlg } })), null);
    assert.equal(PublicChurchContext.churchIdFromSiteToken(jwt.sign({ churchId: "c1", purpose: "public-site" }, Environment.jwtSecret, { algorithm: "HS512" })), null);
    const token = jwt.sign({ churchId: "c1" }, "wrong-secret");
    assert.equal(PublicChurchContext.churchIdFromAuth(req({ headers: { authorization: "Bearer " + token } })), null);
  });

  it("round-trips a site token", () => {
    const token = PublicChurchContext.createSiteToken("c9");
    assert.equal(PublicChurchContext.churchIdFromSiteToken(token), "c9");
  });

  it("rejects a site token with the wrong purpose", () => {
    const token = jwt.sign({ churchId: "c9", purpose: "other" }, Environment.jwtSecret);
    assert.equal(PublicChurchContext.churchIdFromSiteToken(token), null);
  });

  it("bind prefers JWT and flags a mismatched claim", () => {
    const token = jwt.sign({ churchId: "c1" }, Environment.jwtSecret);
    const r = req({ headers: { authorization: "Bearer " + token }, body: { churchId: "c2" } });
    assert.deepEqual(PublicChurchContext.bind(r, "c2"), { churchId: null, mismatch: true });
    assert.deepEqual(PublicChurchContext.bind(r, "c1"), { churchId: "c1", mismatch: false });
  });

  it("bind accepts a matching site token", () => {
    const token = PublicChurchContext.createSiteToken("c1");
    const r = req({ body: { siteToken: token, churchId: "c1" } });
    assert.deepEqual(PublicChurchContext.bind(r, "c1"), { churchId: "c1", mismatch: false });
    assert.deepEqual(PublicChurchContext.bind(r, "c2"), { churchId: null, mismatch: true });
  });

  it("bind reports no bound church when there is no token", () => {
    assert.deepEqual(PublicChurchContext.bind(req({ body: { churchId: "c1" } }), "c1"), { churchId: null, mismatch: false });
  });

  it("bind never returns a churchId on mismatch, so a caller falling back to the claim still gets a flag", () => {
    const token = PublicChurchContext.createSiteToken("c1");
    const bound = PublicChurchContext.bind(req({ body: { siteToken: token } }), "c2");
    assert.equal(bound.mismatch, true);
    assert.equal(bound.churchId, null);
  });
});
