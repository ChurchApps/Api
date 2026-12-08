import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ReminderAdapterRegistry, ReminderAdapter } from "../ReminderAdapter.js";

const fakeAdapter: ReminderAdapter = {
  entityType: "widget",
  category: "event_reminders",
  contentType: "widget",
  loadEntity: async () => ({}),
  getOccurrences: async () => [],
  loadRecipients: async () => [],
  link: () => ""
};

describe("ReminderAdapterRegistry", () => {
  it("registers and retrieves adapters by entityType", () => {
    assert.equal(ReminderAdapterRegistry.has("widget"), false);
    ReminderAdapterRegistry.register(fakeAdapter);
    assert.equal(ReminderAdapterRegistry.has("widget"), true);
    assert.equal(ReminderAdapterRegistry.get("widget"), fakeAdapter);
    assert.equal(ReminderAdapterRegistry.get("nope"), undefined);
  });
});
