import assert from "node:assert/strict";
import { beforeEach, describe, it, mock, type Mock } from "node:test";
import { assertCalledWith } from "../../../__tests__/assertHelpers.js";
/** Tests delegated authorization for the "doing" module: ministry leaders can edit without global Plans:Edit. */

mock.module("@churchapps/apihelper", { exports: { BasePermissions: class {} } });

// Untyped stubs like jest.fn(): they return undefined until a test sets an implementation.
type Stub = Mock<(...args: unknown[]) => Promise<unknown>>;
const loadGroupMembersForPersonMock: Stub = mock.fn(async () => undefined);
const loadGroupMock: Stub = mock.fn(async () => ({ tags: "ministry" }));
const loadPlanMock: Stub = mock.fn(async () => undefined);
const loadPlanTypeMock: Stub = mock.fn(async () => undefined);
const loadPositionMock: Stub = mock.fn(async () => undefined);

mock.module("../../modules/index.js", {
  exports: {
    getMembershipModuleGateway: () => ({ loadGroupMembersForPerson: loadGroupMembersForPersonMock, loadGroup: loadGroupMock }),
    getDoingModuleGateway: () => ({
      loadPlan: loadPlanMock,
      loadPlanType: loadPlanTypeMock,
      loadPosition: loadPositionMock
    })
  }
});

import type { AuthenticatedUser } from "@churchapps/apihelper";
const { PlanAuth } = await import("../PlanAuth.js");

function au(overrides: { hasEditAccess?: boolean; personId?: string | null } = {}) {
  const { hasEditAccess = false, personId = "person1" } = overrides;
  const user: Partial<AuthenticatedUser> = { checkAccess: mock.fn(() => hasEditAccess), churchId: "church1", personId };
  return user as AuthenticatedUser;
}

beforeEach(() => {
  // jest.clearAllMocks(): clear the calls, keep the implementations.
  [loadGroupMembersForPersonMock, loadPlanMock, loadPlanTypeMock, loadPositionMock].forEach((m) => m.mock.resetCalls());
});

describe("PlanAuth.canEditMinistry", () => {
  it("allows anyone with global Plans:Edit access, even with no ministryId", async () => {
    assert.equal(await PlanAuth.canEditMinistry(au({ hasEditAccess: true }), undefined), true);
    assert.equal(loadGroupMembersForPersonMock.mock.callCount(), 0);
  });

  it("denies when there is no ministryId and no global access", async () => {
    assert.equal(await PlanAuth.canEditMinistry(au(), null), false);
  });

  it("denies when the user has no personId", async () => {
    assert.equal(await PlanAuth.canEditMinistry(au({ personId: null }), "min1"), false);
    assert.equal(loadGroupMembersForPersonMock.mock.callCount(), 0);
  });

  it("allows a leader of the ministry's group", async () => {
    loadGroupMembersForPersonMock.mock.mockImplementation(async () => [{ groupId: "other", leader: true }, { groupId: "min1", leader: true }]);
    assert.equal(await PlanAuth.canEditMinistry(au(), "min1"), true);
    assertCalledWith(loadGroupMembersForPersonMock, "church1", "person1");
  });

  it("denies a member of the ministry who does not lead it", async () => {
    for (const leader of [false, 0, undefined]) {
      loadGroupMembersForPersonMock.mock.mockImplementation(async () => [{ groupId: "min1", leader }, { groupId: "min2", leader: true }]);
      assert.equal(await PlanAuth.canEditMinistry(au(), "min1"), false);
    }
  });

  it("denies a leader of a group that is not a ministry", async () => {
    loadGroupMembersForPersonMock.mock.mockImplementation(async () => [{ groupId: "small1", leader: true }]);
    loadGroupMock.mock.mockImplementationOnce(async () => ({ tags: "standard" }));
    assert.equal(await PlanAuth.canEditMinistry(au(), "small1"), false);
  });

  it("denies a person who belongs only to unrelated groups", async () => {
    loadGroupMembersForPersonMock.mock.mockImplementation(async () => [{ groupId: "other", leader: true }]);
    assert.equal(await PlanAuth.canEditMinistry(au(), "min1"), false);
  });

  it("denies safely when the membership gateway returns a non-array", async () => {
    loadGroupMembersForPersonMock.mock.mockImplementation(async () => null);
    assert.equal(await PlanAuth.canEditMinistry(au(), "min1"), false);
  });
});

describe("PlanAuth.canEditPlan", () => {
  it("allows anyone with global Plans:Edit access without loading the plan", async () => {
    assert.equal(await PlanAuth.canEditPlan(au({ hasEditAccess: true }), "plan1"), true);
    assert.equal(loadPlanMock.mock.callCount(), 0);
  });

  it("denies when there is no planId", async () => {
    assert.equal(await PlanAuth.canEditPlan(au(), undefined), false);
  });

  it("allows a leader of the plan's ministry group", async () => {
    loadPlanMock.mock.mockImplementation(async () => ({ ministryId: "min1" }));
    loadGroupMembersForPersonMock.mock.mockImplementation(async () => [{ groupId: "min1", leader: true }]);
    assert.equal(await PlanAuth.canEditPlan(au(), "plan1"), true);
    assertCalledWith(loadPlanMock, "church1", "plan1");
  });

  it("denies when the plan does not resolve to a ministry the user belongs to", async () => {
    loadPlanMock.mock.mockImplementation(async () => null);
    assert.equal(await PlanAuth.canEditPlan(au(), "plan1"), false);
    assert.equal(loadGroupMembersForPersonMock.mock.callCount(), 0);
  });
});

describe("PlanAuth.canEditPlanType", () => {
  it("allows anyone with global Plans:Edit access without loading the plan type", async () => {
    assert.equal(await PlanAuth.canEditPlanType(au({ hasEditAccess: true }), "pt1"), true);
    assert.equal(loadPlanTypeMock.mock.callCount(), 0);
  });

  it("denies when there is no planTypeId", async () => {
    assert.equal(await PlanAuth.canEditPlanType(au(), undefined), false);
  });

  it("allows a leader of the plan type's ministry group", async () => {
    loadPlanTypeMock.mock.mockImplementation(async () => ({ ministryId: "min1" }));
    loadGroupMembersForPersonMock.mock.mockImplementation(async () => [{ groupId: "min1", leader: true }]);
    assert.equal(await PlanAuth.canEditPlanType(au(), "pt1"), true);
    assertCalledWith(loadPlanTypeMock, "church1", "pt1");
  });

  it("denies a member of an unrelated ministry group", async () => {
    loadPlanTypeMock.mock.mockImplementation(async () => ({ ministryId: "min1" }));
    loadGroupMembersForPersonMock.mock.mockImplementation(async () => [{ groupId: "min2", leader: true }]);
    assert.equal(await PlanAuth.canEditPlanType(au(), "pt1"), false);
  });
});

describe("PlanAuth.canEditPosition", () => {
  it("allows anyone with global Plans:Edit access without loading the position", async () => {
    assert.equal(await PlanAuth.canEditPosition(au({ hasEditAccess: true }), "pos1"), true);
    assert.equal(loadPositionMock.mock.callCount(), 0);
  });

  it("denies when there is no positionId", async () => {
    assert.equal(await PlanAuth.canEditPosition(au(), undefined), false);
  });

  it("delegates through the position's plan to the ministry membership check", async () => {
    loadPositionMock.mock.mockImplementation(async () => ({ planId: "plan1" }));
    loadPlanMock.mock.mockImplementation(async () => ({ ministryId: "min1" }));
    loadGroupMembersForPersonMock.mock.mockImplementation(async () => [{ groupId: "min1", leader: true }]);
    assert.equal(await PlanAuth.canEditPosition(au(), "pos1"), true);
    assertCalledWith(loadPositionMock, "church1", "pos1");
    assertCalledWith(loadPlanMock, "church1", "plan1");
  });

  it("denies when the position's plan belongs to a different ministry", async () => {
    loadPositionMock.mock.mockImplementation(async () => ({ planId: "plan1" }));
    loadPlanMock.mock.mockImplementation(async () => ({ ministryId: "min1" }));
    loadGroupMembersForPersonMock.mock.mockImplementation(async () => [{ groupId: "min2", leader: true }]);
    assert.equal(await PlanAuth.canEditPosition(au(), "pos1"), false);
  });

  it("denies safely when the position does not resolve", async () => {
    loadPositionMock.mock.mockImplementation(async () => null);
    assert.equal(await PlanAuth.canEditPosition(au(), "pos1"), false);
    assert.equal(loadPlanMock.mock.callCount(), 0);
  });
});
