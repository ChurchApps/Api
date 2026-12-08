import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PreferenceGateHelper } from "../PreferenceGateHelper.js";
import type { NotificationPreference } from "../../models/index.js";

const CHURCH = "CHU00000001";
const PERSON = "PER00000001";

// 23:30 and 12:00 UTC; with timeZone "UTC" the member-local clock equals these.
const NIGHT = new Date("2026-06-30T23:30:00Z");
const NOON = new Date("2026-06-30T12:00:00Z");
const QUIET = { quietHoursStart: "22:00:00", quietHoursEnd: "07:00:00", timeZone: "UTC" };

describe("PreferenceGateHelper.evaluate", () => {
  it("Layer 2: master mute suppresses non-locked", () => {
    const r = PreferenceGateHelper.evaluate(CHURCH, PERSON, "event_reminders", "push", { pref: { masterMute: true, allowPush: true } });
    assert.equal(r.allow, false);
    assert.equal(r.reason, "master_mute");
  });

  it("Layer 2: allowPush off suppresses the push channel (truthy + numeric 0)", () => {
    assert.equal(PreferenceGateHelper.evaluate(CHURCH, PERSON, "event_reminders", "push", { pref: { allowPush: false } }).reason, "channel_off");
    const numericOff: Record<string, unknown> = { allowPush: 0 }; // a TINYINT column read back as 0
    assert.equal(PreferenceGateHelper.evaluate(CHURCH, PERSON, "event_reminders", "push", { pref: numericOff as NotificationPreference }).reason, "channel_off");
  });

  it("Layer 2: emailFrequency=never suppresses the email channel", () => {
    const r = PreferenceGateHelper.evaluate(CHURCH, PERSON, "group_messages", "email", { pref: { emailFrequency: "never" } });
    assert.equal(r.reason, "channel_off");
  });

  it("Layer 2: sms requires allowSms (default off)", () => {
    assert.equal(PreferenceGateHelper.evaluate(CHURCH, PERSON, "announcements", "sms", { pref: {} }).reason, "channel_off");
  });

  it("Layer 3: transactional reminders bypass quiet hours", () => {
    const r = PreferenceGateHelper.evaluate(CHURCH, PERSON, "event_reminders", "push", { pref: { allowPush: true, ...QUIET }, now: NIGHT });
    assert.equal(r.allow, true);
  });

  it("Layer 3: non-transactional pushes defer during quiet hours", () => {
    const r = PreferenceGateHelper.evaluate(CHURCH, PERSON, "announcements", "push", { pref: { allowPush: true, ...QUIET }, now: NIGHT });
    assert.equal(r.decision, "defer");
    assert.equal(r.allow, false);
    assert.equal(r.reason, "quiet_hours");
    assert.ok(r.deferUntil instanceof Date);
  });

  it("Layer 3: outside quiet hours the push goes through", () => {
    const r = PreferenceGateHelper.evaluate(CHURCH, PERSON, "announcements", "push", { pref: { allowPush: true, ...QUIET }, now: NOON });
    assert.equal(r.allow, true);
  });

  it("Layer 3: email is never quiet-gated", () => {
    const r = PreferenceGateHelper.evaluate(CHURCH, PERSON, "announcements", "email", { pref: { ...QUIET }, now: NIGHT });
    assert.equal(r.allow, true);
  });

  it("Layer 5: an opt-out override suppresses", () => {
    const r = PreferenceGateHelper.evaluate(CHURCH, PERSON, "event_reminders", "push", {
      pref: { allowPush: true },
      overrides: [{ categoryKey: "event_reminders", channel: "push", optedIn: false }]
    });
    assert.equal(r.reason, "category_opt_out");
  });

  it("default-on tier-1 with no overrides is allowed", () => {
    assert.equal(PreferenceGateHelper.evaluate(CHURCH, PERSON, "event_reminders", "push", { pref: { allowPush: true } }).allow, true);
  });

  it("a missing preference row behaves as defaults (allowed)", () => {
    assert.equal(PreferenceGateHelper.evaluate(CHURCH, PERSON, "event_reminders", "push", { pref: null }).allow, true);
  });

  it("Layer 6: a fully muted entity suppresses", () => {
    const r = PreferenceGateHelper.evaluate(CHURCH, PERSON, "event_reminders", "push", {
      pref: { allowPush: true },
      entityType: "event",
      entityId: "E1",
      entityMutes: [{ entityType: "event", entityId: "E1", level: "muted" }]
    });
    assert.equal(r.reason, "entity_muted");
  });

  it("Layer 6: 'mentions' level suppresses non-mentions but allows direct mentions", () => {
    const muteCtx = (isDirectMention: boolean) => ({
      pref: { allowPush: true },
      entityType: "group",
      entityId: "G1",
      isDirectMention,
      entityMutes: [{ entityType: "group", entityId: "G1", level: "mentions" }]
    });
    assert.equal(PreferenceGateHelper.evaluate(CHURCH, PERSON, "group_messages", "push", muteCtx(false)).reason, "entity_muted");
    assert.equal(PreferenceGateHelper.evaluate(CHURCH, PERSON, "group_messages", "push", muteCtx(true)).allow, true);
  });

  it("Layer 6: a mute on a different entity does not suppress", () => {
    const r = PreferenceGateHelper.evaluate(CHURCH, PERSON, "event_reminders", "push", {
      pref: { allowPush: true },
      entityType: "event",
      entityId: "E1",
      entityMutes: [{ entityType: "event", entityId: "OTHER", level: "muted" }]
    });
    assert.equal(r.allow, true);
  });
});

describe("PreferenceGateHelper.evaluate quiet-hours deferUntil across DST", () => {
  const CHI_QUIET = { quietHoursStart: "22:00:00", quietHoursEnd: "07:00:00", timeZone: "America/Chicago" };

  it("spring-forward: defers to the correct UTC instant across the 2026-03-08 CST->CDT jump", () => {
    const now = new Date("2026-03-08T05:30:00Z"); // 23:30 CST on 2026-03-07
    const r = PreferenceGateHelper.evaluate(CHURCH, PERSON, "announcements", "push", { pref: { allowPush: true, ...CHI_QUIET }, now });
    assert.equal(r.decision, "defer");
    assert.equal(r.deferUntil?.toISOString(), "2026-03-08T12:00:00.000Z");
  });

  it("fall-back: defers to the correct UTC instant across the 2026-11-01 CDT->CST repeat", () => {
    const now = new Date("2026-11-01T04:30:00Z"); // 23:30 CDT on 2026-10-31
    const r = PreferenceGateHelper.evaluate(CHURCH, PERSON, "announcements", "push", { pref: { allowPush: true, ...CHI_QUIET }, now });
    assert.equal(r.decision, "defer");
    assert.equal(r.deferUntil?.toISOString(), "2026-11-01T13:00:00.000Z");
  });
});

// Production log: POST /messaging/messages returned 500 "Invalid time zone specified" when a stored
// time zone was not an IANA name (e.g. a made-up region with a trailing space).
describe("PreferenceGateHelper.evaluate with an unusable time zone", () => {
  const pref = { allowPush: true, quietHoursStart: "22:00:00", quietHoursEnd: "07:00:00" };

  it("falls back to the church time zone when the member's is not a real zone", () => {
    const r = PreferenceGateHelper.evaluate(CHURCH, PERSON, "announcements", "push", { pref: { ...pref, timeZone: "Nowhere/Atlantis " }, churchTimeZone: "UTC", now: NIGHT });
    assert.equal(r.decision, "defer");
  });

  it("accepts a valid zone with stray whitespace", () => {
    const r = PreferenceGateHelper.evaluate(CHURCH, PERSON, "announcements", "push", { pref: { ...pref, timeZone: " UTC " }, now: NIGHT });
    assert.equal(r.decision, "defer");
  });

  it("skips quiet hours instead of throwing when no zone is usable", () => {
    const r = PreferenceGateHelper.evaluate(CHURCH, PERSON, "announcements", "push", { pref: { ...pref, timeZone: "Nowhere/Atlantis" }, churchTimeZone: "", now: NIGHT });
    assert.equal(r.allow, true);
  });
});
