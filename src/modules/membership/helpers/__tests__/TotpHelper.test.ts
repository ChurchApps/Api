import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { TotpHelper } from "../TotpHelper.js";

// RFC 6238 Appendix B vectors (SHA1 seed "12345678901234567890"), truncated to 6 digits.
const RFC_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

describe("TotpHelper", () => {
  it("matches the RFC 6238 test vectors", () => {
    assert.equal(TotpHelper.codeAt(RFC_SECRET, Math.floor(59 / 30)), "287082");
    assert.equal(TotpHelper.codeAt(RFC_SECRET, Math.floor(1111111109 / 30)), "081804");
    assert.equal(TotpHelper.codeAt(RFC_SECRET, Math.floor(2000000000 / 30)), "279037");
  });

  it("accepts one step of drift and nothing further", () => {
    const now = 1111111109 * 1000;
    const step = TotpHelper.currentStep(now);
    assert.equal(TotpHelper.matchStep(RFC_SECRET, TotpHelper.codeAt(RFC_SECRET, step - 1), now), step - 1);
    assert.equal(TotpHelper.matchStep(RFC_SECRET, TotpHelper.codeAt(RFC_SECRET, step + 1), now), step + 1);
    assert.equal(TotpHelper.matchStep(RFC_SECRET, TotpHelper.codeAt(RFC_SECRET, step - 2), now), null);
    assert.equal(TotpHelper.matchStep(RFC_SECRET, "abc123", now), null);
  });

  it("generates 32-char base32 secrets that round-trip", () => {
    const secret = TotpHelper.generateSecret();
    assert.match(secret, /^[A-Z2-7]{32}$/);
    const code = TotpHelper.codeAt(secret, TotpHelper.currentStep());
    assert.notEqual(TotpHelper.matchStep(secret, code), null);
  });
});
