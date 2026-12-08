import assert from "node:assert/strict";
import { describe, it } from "node:test";
import crypto from "crypto";
import { SquareHelper } from "../SquareHelper.js";

function sign(url: string, body: string, key: string, alg: "sha256" | "sha1") {
  return crypto.createHmac(alg, key).update(url + body).digest("base64");
}

describe("SquareHelper.validateWebhookSignature", () => {
  const url = "https://api.example.com/giving/donate/webhook/square?churchId=c1";
  const body = '{"type":"payment.updated"}';
  const key = "whsec_test_key";

  it("accepts a valid HMAC-SHA256 signature", () => {
    assert.equal(SquareHelper.validateWebhookSignature(body, sign(url, body, key, "sha256"), url, key), true);
  });

  it("accepts a valid HMAC-SHA1 signature", () => {
    assert.equal(SquareHelper.validateWebhookSignature(body, sign(url, body, key, "sha1"), url, key), true);
  });

  it("rejects an empty signature, key, url, or body", () => {
    const sig = sign(url, body, key, "sha256");
    assert.equal(SquareHelper.validateWebhookSignature(body, "", url, key), false);
    assert.equal(SquareHelper.validateWebhookSignature(body, sig, url, ""), false);
    assert.equal(SquareHelper.validateWebhookSignature(body, sig, "", key), false);
    assert.equal(SquareHelper.validateWebhookSignature("", sig, url, key), false);
  });

  it("rejects a tampered body", () => {
    const sig = sign(url, body, key, "sha256");
    assert.equal(SquareHelper.validateWebhookSignature(body + "x", sig, url, key), false);
  });
});
