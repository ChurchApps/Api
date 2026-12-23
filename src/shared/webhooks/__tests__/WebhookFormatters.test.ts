import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ALL_WEBHOOK_EVENTS } from "../WebhookEvents.js";
import { samplePayloadFor } from "../WebhookSamplePayloads.js";
import { formatForConnector, describeEvent } from "../WebhookFormatters.js";

function envelopeFor(event: string) {
  return { event, churchId: "church123", occurredAt: "2026-05-19T00:00:00.000Z", data: samplePayloadFor(event, "church123") };
}

describe("formatForConnector", () => {
  it("returns the raw envelope JSON for the standard connector", () => {
    const env = envelopeFor("person.created");
    const body = formatForConnector("standard", env);
    assert.deepEqual(JSON.parse(body), env);
  });

  it("treats an undefined connectorType as standard", () => {
    const env = envelopeFor("group.created");
    assert.deepEqual(JSON.parse(formatForConnector(undefined, env)), env);
  });

  it("wraps every event in a Slack {text} message", () => {
    ALL_WEBHOOK_EVENTS.forEach((event) => {
      const body = JSON.parse(formatForConnector("slack", envelopeFor(event)));
      assert.equal(typeof body.text, "string");
      assert.ok(body.text.length > 0);
      assert.equal(body.content, undefined);
    });
  });

  it("wraps every event in a Discord {content} message", () => {
    ALL_WEBHOOK_EVENTS.forEach((event) => {
      const body = JSON.parse(formatForConnector("discord", envelopeFor(event)));
      assert.equal(typeof body.content, "string");
      assert.ok(body.content.length > 0);
      assert.equal(body.text, undefined);
    });
  });
});

describe("describeEvent", () => {
  it("includes the person name for person events", () => {
    assert.ok(describeEvent(envelopeFor("person.created")).includes("Sample Person"));
  });

  it("formats a USD donation amount", () => {
    assert.ok(describeEvent(envelopeFor("donation.created")).includes("$50.00"));
  });

  it("reports what a refund sent back, not what is left of the gift", () => {
    const data = { ...samplePayloadFor("donation.refunded", "c"), amount: 70, refundAmount: 30 };
    assert.ok(describeEvent({ ...envelopeFor("donation.refunded"), data }).includes("$30.00 from Sample Person"));
  });

  it("includes the event title for calendar events", () => {
    assert.ok(describeEvent(envelopeFor("event.created")).includes("Sample Event"));
  });

  it("falls back to the raw event name for an unknown event", () => {
    assert.ok(describeEvent({ event: "mystery.event", churchId: "c", occurredAt: "", data: {} }).includes("mystery.event"));
  });
});
