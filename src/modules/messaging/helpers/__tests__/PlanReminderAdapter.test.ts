import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import { assertCalledWith } from "../../../../__tests__/assertHelpers.js";

const getReposMock = mock.fn<(m: string) => Promise<unknown>>();
mock.module("../../../../shared/infrastructure/RepoManager.js", { exports: { RepoManager: { getRepos: (...a: [string]) => getReposMock(...a) } } });

const buildPlanReminderEmails = mock.fn(async (..._a: unknown[]) => ({ P1: { subject: "s", html: "h" } }));
mock.module("../../../../shared/modules/DoingModuleGateway.js", { exports: { getDoingModuleGateway: () => ({ buildPlanReminderEmails }) } });

mock.module("../../../../shared/modules/MembershipModuleGateway.js", { exports: { getMembershipModuleGateway: () => ({}) } });

const { PlanReminderAdapter } = await import("../adapters/PlanReminderAdapter.js");

describe("PlanReminderAdapter.loadScopeEntities", () => {
  it("queries the doing repo for plans of the planType inside the window", async () => {
    const loadByPlanTypeIdInRange = mock.fn(async (..._a: unknown[]) => [{ id: "PL1" }, { id: "PL2" }]);
    getReposMock.mock.mockImplementation(async () => ({ plan: { loadByPlanTypeIdInRange } }));
    const from = new Date("2026-12-01T00:00:00Z");
    const to = new Date("2026-12-15T00:00:00Z");
    const res = await PlanReminderAdapter.loadScopeEntities!("CH1", "PT1", from, to);
    assertCalledWith(loadByPlanTypeIdInRange, "CH1", "PT1", from, to);
    assert.deepEqual(res, [{ id: "PL1" }, { id: "PL2" }]);
  });
});

describe("PlanReminderAdapter.buildEmails", () => {
  beforeEach(() => buildPlanReminderEmails.mock.resetCalls());

  it("delegates to the doing gateway with the plan's church, plan id, personIds and custom message", async () => {
    const res = await PlanReminderAdapter.buildEmails!(
      { id: "PLAN1", churchId: "CH1" },
      "2026-12-10T10:00:00",
      [{ personId: "P1" }, { personId: "P2" }],
      "Arrive 30 min early"
    );
    assertCalledWith(buildPlanReminderEmails, "CH1", "PLAN1", ["P1", "P2"], "Arrive 30 min early");
    assert.deepEqual(res, { P1: { subject: "s", html: "h" } });
  });

  it("returns null (no gateway call) when there are no recipients", async () => {
    const res = await PlanReminderAdapter.buildEmails!({ id: "PLAN1", churchId: "CH1" }, "iso", [], undefined);
    assert.equal(res, null);
    assert.equal(buildPlanReminderEmails.mock.callCount(), 0);
  });
});

describe("PlanReminderAdapter.link", () => {
  it("uses the real plan detail route, not the non-existent /my/plans", () => {
    assert.equal(PlanReminderAdapter.link({ id: "PLAN1" }, ""), "/mobile/plans/PLAN1");
  });

  it("returns an empty link when there is no plan id", () => {
    assert.equal(PlanReminderAdapter.link({}, ""), "");
  });
});
