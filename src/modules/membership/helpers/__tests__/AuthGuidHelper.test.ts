import assert from "node:assert/strict";
import { describe, it, test } from "node:test";
import { AuthGuidHelper } from "../AuthGuidHelper.js";

describe("AuthGuidHelper", () => {
  it("mints a raw uuid and a hashed stored value with TTL", () => {
    const before = Date.now();
    const { raw, stored } = AuthGuidHelper.mint();
    const parsed = AuthGuidHelper.parse(stored);
    assert.match(raw, /^[0-9a-f-]{36}$/i);
    assert.ok(!stored.includes(raw));
    assert.equal(parsed?.hash, AuthGuidHelper.hash(raw));
    assert.equal(parsed?.loginUsed, false);
    assert.ok(parsed?.expires >= before + AuthGuidHelper.ttlMs);
    assert.ok(parsed?.expires <= Date.now() + AuthGuidHelper.ttlMs);
  });

  it("allows one login then rejects reuse while set-password still works", () => {
    const { raw, stored } = AuthGuidHelper.mint();
    assert.equal(AuthGuidHelper.canLogin(stored), true);
    assert.equal(AuthGuidHelper.canSetPassword(stored), true);

    const used = AuthGuidHelper.markLoginUsed(stored, raw);
    assert.equal(AuthGuidHelper.canLogin(used), false);
    assert.equal(AuthGuidHelper.canSetPassword(used), true);
    assert.equal(AuthGuidHelper.parse(used)?.hash, AuthGuidHelper.hash(raw));
  });

  it("rejects expired tokens for login and set-password", () => {
    const { raw } = AuthGuidHelper.mint();
    const expired = `${AuthGuidHelper.hash(raw)}:${Date.now() - 1}`;
    assert.equal(AuthGuidHelper.canLogin(expired), false);
    assert.equal(AuthGuidHelper.canSetPassword(expired), false);
  });

  it("treats empty as unusable and legacy plaintext as one-time login", () => {
    assert.equal(AuthGuidHelper.canLogin(""), false);
    assert.equal(AuthGuidHelper.canSetPassword(""), false);
    assert.equal(AuthGuidHelper.canLogin(undefined), false);

    const legacy = "11111111-1111-4111-8111-111111111111";
    assert.equal(AuthGuidHelper.parse(legacy), null);
    assert.equal(AuthGuidHelper.canLogin(legacy), true);
    const used = AuthGuidHelper.markLoginUsed(legacy, legacy);
    assert.equal(AuthGuidHelper.canLogin(used), false);
    assert.equal(AuthGuidHelper.canSetPassword(used), true);
  });
});

test("invite guid never expires", () => {
  const { stored } = AuthGuidHelper.mint(true);
  assert.equal(AuthGuidHelper.isExpired(stored), false);
  assert.equal(AuthGuidHelper.canSetPassword(stored), true);
});
