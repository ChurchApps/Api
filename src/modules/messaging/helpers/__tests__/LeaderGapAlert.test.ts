// Leader gap alert (plan-type reminder with recipientMode "leaderGaps"), driven through the real
// engine dispatcher and PlanReminderAdapter with the doing/membership gateways stubbed.
import assert from "node:assert/strict";
import { before, beforeEach, describe, it, mock } from "node:test";
import { assertCalledWith } from "../../../../__tests__/assertHelpers.js";
import type { NotificationHelper } from "../NotificationHelper.js";
import type { Repos } from "../../repositories/index.js";
import type { ReminderDefinition, ReminderOccurrence } from "../../models/index.js";

// beforeEach recreates this (Jest's mockReset); the module mock reads the current one through a wrapper.
let createNotificationsMock = mock.fn<typeof NotificationHelper.createNotifications>();
mock.module("../NotificationHelper.js", { exports: { NotificationHelper: { createNotifications: (...a: Parameters<typeof NotificationHelper.createNotifications>) => createNotificationsMock(...a) } } });

const loadGroupLeaderPersonIds = mock.fn(async (..._a: unknown[]): Promise<string[]> => ["L1", "L2", "L1"]);
mock.module("../../../../shared/modules/MembershipModuleGateway.js", { exports: { getMembershipModuleGateway: () => ({ loadChurch: async () => ({ timeZone: "UTC" }), loadGroupLeaderPersonIds }) } });

let loadPlanGapSummary = mock.fn(async (..._a: unknown[]): Promise<string | null> => null);
const buildPlanGapEmails = mock.fn(async (_c: string, _p: string, ids: string[]) => Object.fromEntries(ids.map((id) => [id, { subject: "Scheduling gaps: Sunday", html: "<p>gaps</p>" }])));
const buildPlanReminderEmails = mock.fn(async (..._a: unknown[]) => ({}));
mock.module("../../../../shared/modules/DoingModuleGateway.js", { exports: { getDoingModuleGateway: () => ({ loadPlanGapSummary: (...a: unknown[]) => loadPlanGapSummary(...a), buildPlanGapEmails, buildPlanReminderEmails }) } });

const plan = { id: "PL1", churchId: "CH1", ministryId: "MIN1", name: "Sunday", serviceDate: new Date("2026-12-06T00:00:00Z") };
const loadForReminder = mock.fn(async (..._a: unknown[]) => [{ personId: "V1" }]);
mock.module("../../../../shared/infrastructure/RepoManager.js", { exports: { RepoManager: { getRepos: async () => ({ plan: { load: async () => plan }, assignment: { loadForReminder } }) } } });

const { ReminderEngine } = await import("../ReminderEngine.js");
const { ReminderAdapterRegistry } = await import("../ReminderAdapter.js");
const { PlanReminderAdapter, LEADER_GAPS_MODE } = await import("../adapters/PlanReminderAdapter.js");

const occ: ReminderOccurrence = {
  id: "O1",
  churchId: "CH1",
  definitionId: "D1",
  entityType: "plan",
  entityId: "PL1",
  category: "serving_schedule",
  message: null,
  occLocalISO: "2026-12-06T09:00:00"
};

function buildRepos(def: ReminderDefinition, sent: string[] = []) {
  return {
    reminderOccurrence: {
      loadDue: mock.fn(async (): Promise<ReminderOccurrence[]> => [occ]),
      claim: mock.fn(async () => true),
      markSent: mock.fn(async (..._a: unknown[]) => {}),
      markCancelled: mock.fn(async () => {}),
      markFailed: mock.fn(async () => {}),
      markRetry: mock.fn(async () => {})
    },
    reminderDefinition: { load: mock.fn(async () => def) },
    reminderSentLog: {
      loadPersonIdsForOccurrence: mock.fn(async (): Promise<string[]> => sent),
      insertIgnore: mock.fn(async () => {})
    }
  };
}

const gapDef: ReminderDefinition = { id: "D1", churchId: "CH1", enabled: true, recipientMode: LEADER_GAPS_MODE, channels: "push,email" };

before(() => ReminderAdapterRegistry.register(PlanReminderAdapter));
beforeEach(() => {
  createNotificationsMock = mock.fn<typeof NotificationHelper.createNotifications>(async () => []);
  loadPlanGapSummary = mock.fn(async (..._a: unknown[]): Promise<string | null> => null);
  loadGroupLeaderPersonIds.mock.resetCalls();
  buildPlanGapEmails.mock.resetCalls();
  buildPlanReminderEmails.mock.resetCalls();
});

describe("leader gap alert", () => {
  it("sends nothing when the plan has no gaps", async () => {
    const repos = buildRepos(gapDef);
    ReminderEngine.init(repos as unknown as Repos);
    await ReminderEngine.scan();
    assert.equal(createNotificationsMock.mock.callCount(), 0);
    assert.equal(loadGroupLeaderPersonIds.mock.callCount(), 0);
    assertCalledWith(repos.reminderOccurrence.markSent, "O1", 0);
  });

  it("sends one message to the ministry's leaders listing the gaps, with a link to the plan", async () => {
    loadPlanGapSummary.mock.mockImplementation(async () => "Scheduling gaps for Sunday. Unfilled: Drums. Unconfirmed: Ann Lee");
    const repos = buildRepos(gapDef);
    ReminderEngine.init(repos as unknown as Repos);
    await ReminderEngine.scan();

    assertCalledWith(loadGroupLeaderPersonIds, "CH1", "MIN1");
    assert.equal(createNotificationsMock.mock.callCount(), 1);
    const call = createNotificationsMock.mock.calls[0].arguments;
    assert.deepEqual(call[0], ["L1", "L2"]);
    assert.equal(call[1], "CH1");
    assert.equal(call[3], "PL1");
    assert.equal(call[4], "Scheduling gaps for Sunday. Unfilled: Drums. Unconfirmed: Ann Lee");
    assert.equal(call[5], "/mobile/plans/PL1");
    assertCalledWith(buildPlanGapEmails, "CH1", "PL1", ["L1", "L2"]);
    assert.equal(buildPlanReminderEmails.mock.callCount(), 0);
    assert.equal(call[7]?.emailByPerson?.L1?.subject, "Scheduling gaps: Sunday");
    assert.equal(repos.reminderSentLog.insertIgnore.mock.callCount(), 2);
  });

  it("is not sent twice for the same plan and reminder", async () => {
    loadPlanGapSummary.mock.mockImplementation(async () => "Scheduling gaps for Sunday. Unfilled: Drums");
    ReminderEngine.init(buildRepos(gapDef, ["L1", "L2"]) as unknown as Repos);
    await ReminderEngine.scan();
    assert.equal(createNotificationsMock.mock.callCount(), 0);
  });

  it("sends nothing when the plan has no ministry to take leaders from", async () => {
    loadPlanGapSummary.mock.mockImplementation(async () => "Scheduling gaps for Sunday. Unfilled: Drums");
    const recipients = await PlanReminderAdapter.loadRecipients("CH1", { ...plan, ministryId: undefined }, "", LEADER_GAPS_MODE);
    assert.deepEqual(recipients, []);
  });

  it("is off by default: a volunteer reminder never reaches leaders", async () => {
    loadPlanGapSummary.mock.mockImplementation(async () => "Scheduling gaps for Sunday. Unfilled: Drums");
    ReminderEngine.init(buildRepos({ ...gapDef, recipientMode: "assignments" }) as unknown as Repos);
    await ReminderEngine.scan();
    assert.equal(loadGroupLeaderPersonIds.mock.callCount(), 0);
    assert.equal(loadPlanGapSummary.mock.callCount(), 0);
    assert.deepEqual(createNotificationsMock.mock.calls[0].arguments[0], ["V1"]);
    assert.equal(createNotificationsMock.mock.calls[0].arguments[4], "Reminder: you're serving at Sunday");
  });
});
