import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { credentialScopes, credentialType, isDelegated } from "../credential.js";
import { scopesWithin } from "../Scopes.js";

const DAY = 24 * 60 * 60;
const church = { churchId: "c1", permissions: [] as string[], iat: 1000 };
const context = (details: object) => ({ user: { details } });

describe("credentialType", () => {
  it("reads the tokenType claim, treating an unknown one as delegated", () => {
    assert.equal(credentialType({ ...church, tokenType: "session", exp: 1000 + 60 }), "session");
    assert.equal(credentialType({ ...church, tokenType: "oauth", exp: 1000 + 2 * DAY }), "oauth");
    assert.equal(credentialType({ ...church, tokenType: "apiKey" }), "apiKey");
    assert.equal(credentialType({ tokenType: "other" }), "oauth");
  });

  it("tells church tokens without the claim apart by lifetime", () => {
    assert.equal(credentialType({ ...church, exp: 1000 + 2 * DAY }), "session");
    assert.equal(credentialType({ ...church, exp: 1000 + 7 * DAY }), "oauth");
    assert.equal(credentialType({ ...church, exp: 1000 + 900 }), "oauth");
    assert.equal(credentialType(church), "oauth");
  });

  it("accepts plain user tokens of any lifetime", () => {
    assert.equal(credentialType({ iat: 1000, exp: 1000 + 600 }), "session");
  });

  it("does not call an anonymous request delegated", () => {
    assert.equal(isDelegated({ user: null }), false);
    assert.equal(isDelegated(undefined), false);
  });
});

describe("credentialScopes", () => {
  it("is unlimited for a sign-in and unknown for an OAuth token without the claim", () => {
    assert.deepEqual(credentialScopes(context({ ...church, exp: 1000 + 2 * DAY })), []);
    assert.equal(credentialScopes(context({ ...church, exp: 1000 + 7 * DAY })), undefined);
    assert.deepEqual(credentialScopes(context({ tokenType: "apiKey", scopes: ["people:read"] })), ["people:read"]);
  });
});

describe("scopesWithin", () => {
  it("allows equal or narrower access only", () => {
    assert.equal(scopesWithin(["people:read"], ["people:write", "settings:write"]), true);
    assert.equal(scopesWithin(["people:write"], ["people:read", "settings:write"]), false);
    assert.equal(scopesWithin(["donations:read"], ["settings:write"]), false);
    assert.equal(scopesWithin([], ["settings:write"]), false);
    assert.equal(scopesWithin(["station:self"], ["settings:write"]), false);
  });

  it("does not limit an unlimited caller, and refuses when the caller's scopes are unknown", () => {
    assert.equal(scopesWithin([], []), true);
    assert.equal(scopesWithin(["people:write"], []), true);
    assert.equal(scopesWithin(["people:read"], undefined), false);
  });
});
