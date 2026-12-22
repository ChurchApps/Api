import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isSensitiveName, sanitizeAuditValue } from "../AuditRedaction.js";

describe("isSensitiveName", () => {
  for (const name of `password currentPassword newPassword clientSecret client_secret apiSecret token refresh_token fcmToken privateKey PRIVATE-KEY apiKey webhookKey
    connectorConfig authGuid mfaCode backupCodes user_code codeVerifier account_number routingNumber cardNumber cvc cvv nonce jwt pin auth`.split(/\s+/)) it(`redacts ${name}`, () => assert.equal(isSensitiveName(name), true));

  // Every column of the tables a batch undo writes back, plus common look-alikes.
  for (const name of `id churchId name displayName firstName email birthDate membershipStatus householdId photoUpdated importKey donorNumber nametagNotes conversationId
    optedOut roleId apiName contentType contentId action userId addedBy categoryName parentPickup slug joinPolicy leader timezone zip accessStartTime
    accessEndTime thankYouMessage keyName value public placeholder choices showIf taxDeductible productId batchId methodDetails transactionId currency
    amount memo pinned author secretary announcement couponCode code`.split(/\s+/)) it(`keeps ${name}`, () => assert.equal(isSensitiveName(name), false));
});

describe("sanitizeAuditValue", () => {
  it("redacts nested fields and settings whose keyName is a secret", () => {
    assert.deepEqual(sanitizeAuditValue({ after: [{ keyName: "praiseChartsAccessToken", value: "abc" }, { keyName: "currency", value: "usd" }, { provider: "x", apiKey: "k" }] }), { after: [{ keyName: "praiseChartsAccessToken", value: "[redacted]" }, { keyName: "currency", value: "usd" }, { provider: "x", apiKey: "[redacted]" }] });
  });
});
