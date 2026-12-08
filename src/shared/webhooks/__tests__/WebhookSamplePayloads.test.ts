import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ALL_WEBHOOK_EVENTS, isValidWebhookEvent } from "../WebhookEvents.js";
import { samplePayloadFor, hasSamplePayload } from "../WebhookSamplePayloads.js";

describe("WebhookEvents catalog", () => {
  const phase2Events = [
    "donation.created",
    "donation.updated",
    "attendance.recorded",
    "session.created",
    "form.submission.created",
    "event.created",
    "event.updated",
    "event.destroyed"
  ];

  it("includes every Phase 2 event", () => {
    phase2Events.forEach((e) => {
      assert.ok(ALL_WEBHOOK_EVENTS.includes(e));
      assert.equal(isValidWebhookEvent(e), true);
    });
  });

  it("includes registration.created and registration.cancelled", () => {
    assert.equal(isValidWebhookEvent("registration.created"), true);
    assert.equal(isValidWebhookEvent("registration.cancelled"), true);
  });

  it("rejects unknown events", () => {
    assert.equal(isValidWebhookEvent("donation.refunded"), false);
  });
});

describe("WebhookSamplePayloads", () => {
  it("has an explicit sample for every catalog event", () => {
    ALL_WEBHOOK_EVENTS.forEach((e) => assert.equal(hasSamplePayload(e), true));
  });

  it("stamps the given churchId onto the sample data", () => {
    ALL_WEBHOOK_EVENTS.forEach((e) => {
      const data = samplePayloadFor(e, "church123");
      assert.equal(data.churchId, "church123");
    });
  });
});
