import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { NotificationCategoryHelper } from "../NotificationCategoryHelper.js";

describe("NotificationCategoryHelper.categoryFor", () => {
  it("maps known content types", () => {
    assert.equal(NotificationCategoryHelper.categoryFor("privateMessage"), "direct_messages");
    assert.equal(NotificationCategoryHelper.categoryFor("eventRequest"), "direct_messages");
    assert.equal(NotificationCategoryHelper.categoryFor("assignment"), "serving_schedule");
    assert.equal(NotificationCategoryHelper.categoryFor("task"), "tasks");
    assert.equal(NotificationCategoryHelper.categoryFor("groupPushNotification"), "announcements");
    assert.equal(NotificationCategoryHelper.categoryFor("groupJoinRequest"), "group_activity");
    assert.equal(NotificationCategoryHelper.categoryFor("event"), "event_reminders");
  });

  it("maps generic notifications via innerType", () => {
    assert.equal(NotificationCategoryHelper.categoryFor("notification", "group"), "group_messages");
    assert.equal(NotificationCategoryHelper.categoryFor("notification", "event"), "event_reminders");
  });

  it("falls back to group_messages for unmapped / bare types (never a locked one)", () => {
    assert.equal(NotificationCategoryHelper.categoryFor("notification"), "group_messages");
    assert.equal(NotificationCategoryHelper.categoryFor("notification", "somethingNew"), "group_messages");
    assert.equal(NotificationCategoryHelper.categoryFor("totallyUnknown"), "group_messages");
    assert.equal(NotificationCategoryHelper.categoryFor(undefined), "group_messages");
    assert.equal(NotificationCategoryHelper.isLocked(NotificationCategoryHelper.categoryFor("totallyUnknown")), false);
  });
});

describe("NotificationCategoryHelper tiers / transactional", () => {
  it("no category is currently locked (tier 0)", () => {
    NotificationCategoryHelper.all().forEach((c) => assert.equal(NotificationCategoryHelper.isLocked(c.categoryKey), false));
  });

  it("classifies transactional categories (quiet-hours / cap bypass)", () => {
    ["event_reminders", "serving_schedule", "tasks", "direct_messages"].forEach((c) =>
      assert.equal(NotificationCategoryHelper.isTransactional(c), true));
    ["announcements", "group_messages", "group_activity"].forEach((c) =>
      assert.equal(NotificationCategoryHelper.isTransactional(c), false));
  });

  it("reminders are never locked", () => {
    ["event_reminders", "serving_schedule", "tasks"].forEach((c) => assert.equal(NotificationCategoryHelper.isLocked(c), false));
  });
});

describe("NotificationCategoryHelper.effectiveOptIn (absence-means-default)", () => {
  it("tier-1 defaults to its default channel set when no override exists", () => {
    assert.equal(NotificationCategoryHelper.effectiveOptIn("event_reminders", "push", []), true);
    assert.equal(NotificationCategoryHelper.effectiveOptIn("event_reminders", "email", []), true);
    // in_app is in default channels; sms is default only for reminder categories (still behind allowSms)
    assert.equal(NotificationCategoryHelper.effectiveOptIn("event_reminders", "in_app", []), true);
    assert.equal(NotificationCategoryHelper.effectiveOptIn("event_reminders", "sms", []), true);
    assert.equal(NotificationCategoryHelper.effectiveOptIn("announcements", "sms", []), false);
  });

  it("an override wins over the default", () => {
    assert.equal(NotificationCategoryHelper.effectiveOptIn("event_reminders", "push", [{ categoryKey: "event_reminders", channel: "push", optedIn: false }]), false);
    assert.equal(NotificationCategoryHelper.effectiveOptIn("group_activity", "push", [{ categoryKey: "group_activity", channel: "push", optedIn: true }]), true);
  });
});
