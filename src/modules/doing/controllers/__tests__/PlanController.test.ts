import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type express from "express";
import type { AuthenticatedUser } from "@churchapps/apihelper";
import type { Repos } from "../../repositories/index.js";
import type { Plan } from "../../models/index.js";
import { assertCalledWith, assertCalledWithMatching, assertObjectContains } from "../../../../__tests__/assertHelpers.js";

mock.module("../../../../shared/helpers/Environment.js", { exports: { Environment: {} } });
const AssignmentWorkflowHelper = { workflowType: "assignmentConfirmation", issuePlan: mock.fn(), validateWorkflow: mock.fn() };
mock.module("../../helpers/AssignmentWorkflowHelper.js", { exports: { AssignmentWorkflowHelper } });

mock.module("../DoingBaseController.js", { exports: { DoingBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
const PlanAuth = { canEditMinistry: mock.fn(async () => true), canEditPlan: mock.fn(async () => true) };
mock.module("../../../../shared/helpers/index.js", { exports: { PlanAuth, Permissions: undefined } });
const getMembershipModuleGateway = mock.fn();
mock.module("../../../../shared/modules/index.js", { exports: { getMembershipModuleGateway, getMessagingModuleGateway: undefined } });
mock.module("../../../../shared/events/InternalEventBus.js", { exports: { InternalEventBus: { publish: mock.fn() } } });
mock.module("../../helpers/PlanHelper.js", { exports: { PlanHelper: {} } });
const VolunteerRequestHelper = { send: mock.fn() };
mock.module("../../helpers/VolunteerRequestHelper.js", { exports: { VolunteerRequestHelper } });
mock.module("../../helpers/MatrixEmailHelper.js", { exports: { MatrixEmailHelper: {}, groupOverviewByPerson: undefined } });
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: {} } });

const { PlanController } = await import("../PlanController.js");

type Fn = ReturnType<typeof mock.fn>;
type MockRepos = Record<string, Record<string, Fn>>;
const req = (r: Partial<express.Request>) => r as express.Request;
const res = {} as express.Response;

function makeController(repos: MockRepos) {
  const controller = new PlanController();
  controller.repos = Object.assign({} as Repos, repos);
  controller.actionWrapper = async (_req, _res, action) => action({ churchId: "c1", personId: "p1" } as AuthenticatedUser);
  return controller;
}

describe("PlanController.copy", () => {
  let repos: MockRepos;
  let ids: number;
  const withId = async <T extends { id?: string }>(x: T) => ({ ...x, id: x.id || "new" + (++ids) });

  beforeEach(() => {
    ids = 0;
    repos = {
      plan: { load: mock.fn(async () => ({ id: "old", serviceDate: new Date("2026-09-20") })), save: mock.fn(withId) },
      time: { loadByPlanId: mock.fn(async () => [{ id: "t1", startTime: new Date("2026-09-20T09:00:00"), endTime: new Date("2026-09-20T10:00:00") }]), save: mock.fn(withId) },
      position: { loadByPlanId: mock.fn(async () => [{ id: "pos1", name: "Worship Leader" }]), save: mock.fn(withId) },
      assignment: { loadByPlanId: mock.fn(async () => []), save: mock.fn(withId) },
      planItem: { loadForPlan: mock.fn(async () => [{ id: "pi1", label: "Opening Hymn" }]), save: mock.fn(withId) },
      planItemTime: { loadByPlanId: mock.fn(async () => { throw new Error("Unknown column 'planItemTimes.positionId' in 'field list'"); }), save: mock.fn(withId) }
    };
  });

  // Issue #1121: the new plan is already saved when exclusions are copied, so a failure
  // there must not turn the whole copy into a 500 (the user retries and gets duplicates).
  it("returns the new plan with its service order when copying exclusions fails", async () => {
    const body = { name: "Next Sunday", ministryId: "m1", serviceDate: "2026-09-27", copyMode: "positions", copyServiceOrder: true };
    const result = await makeController(repos).copy("old", req({ body }), res);
    assertObjectContains(result, { id: "new1", name: "Next Sunday" });
    assert.equal(repos.plan.save.mock.callCount(), 1);
    assertCalledWithMatching(repos.planItem.save, { label: "Opening Hymn", planId: "new1" });
  });

  it("carries the previous plan's notes and signup deadline over when the request omits them", async () => {
    repos.plan.load = mock.fn(async () => ({ id: "old", serviceDate: new Date("2026-09-20"), notes: "Bring extra chairs", signupDeadlineHours: 48 }));
    const body = { name: "Next Sunday", ministryId: "m1", serviceDate: "2026-09-27", copyMode: "none", copyServiceOrder: true };
    await makeController(repos).copy("old", req({ body }), res);
    assertCalledWithMatching(repos.plan.save, { notes: "Bring extra chairs", signupDeadlineHours: 48 });
  });

  it("keeps notes and signup deadline from the request when it supplies them", async () => {
    repos.plan.load = mock.fn(async () => ({ id: "old", serviceDate: new Date("2026-09-20"), notes: "Old notes", signupDeadlineHours: 48 }));
    const body = { name: "Next Sunday", ministryId: "m1", serviceDate: "2026-09-27", notes: "New notes", signupDeadlineHours: 24, copyMode: "none", copyServiceOrder: true };
    await makeController(repos).copy("old", req({ body }), res);
    assertCalledWithMatching(repos.plan.save, { notes: "New notes", signupDeadlineHours: 24 });
  });

  // Issue #1325: a deadline the user cleared stays cleared on the copy.
  it("keeps a cleared signup deadline cleared instead of reviving the old one", async () => {
    repos.plan.load = mock.fn(async () => ({ id: "old", serviceDate: new Date("2026-09-20"), signupDeadlineHours: 48 }));
    const body = { name: "Next Sunday", ministryId: "m1", serviceDate: "2026-09-27", signupDeadlineHours: null, copyMode: "none" };
    await makeController(repos).copy("old", req({ body }), res);
    assertCalledWithMatching(repos.plan.save, { signupDeadlineHours: null });
  });

  // Issue #1183: copying a plan should keep its volunteer settings too.
  it("carries the previous plan's volunteer settings over when the request omits them", async () => {
    repos.plan.load = mock.fn(async () => ({ id: "old", serviceDate: new Date("2026-09-20"), showVolunteerNames: false, autoReplaceOnDecline: true }));
    const body = { name: "Next Sunday", ministryId: "m1", serviceDate: "2026-09-27", copyMode: "none" };
    await makeController(repos).copy("old", req({ body }), res);
    assertCalledWithMatching(repos.plan.save, { showVolunteerNames: false, autoReplaceOnDecline: true });
  });

  // Issue #1183: "copy from previous" inside an open plan must fill that plan, not insert a duplicate.
  it("copies into an existing plan when targetPlanId is set", async () => {
    repos.plan.load = mock.fn(async (_c: string, planId: string) => planId === "target"
      ? { id: "target", name: "This Sunday", ministryId: "m1", serviceDate: new Date("2026-09-27") }
      : { id: "old", serviceDate: new Date("2026-09-20") });
    const body = { ministryId: "m1", serviceDate: "2026-09-27", copyMode: "positions", targetPlanId: "target" };
    const result = await makeController(repos).copy("old", req({ body }), res);
    assert.equal(repos.plan.save.mock.callCount(), 0);
    assertCalledWithMatching(repos.position.save, { name: "Worship Leader", planId: "target" });
    assertObjectContains(result, { id: "target", name: "This Sunday" });
  });

  it("rejects copying into a target plan the user cannot edit", async () => {
    PlanAuth.canEditPlan.mock.mockImplementationOnce(async () => false);
    repos.plan.load = mock.fn(async (_c: string, planId: string) => ({ id: planId, ministryId: "m1", serviceDate: new Date("2026-09-27") }));
    const body = { ministryId: "m1", serviceDate: "2026-09-27", copyMode: "positions", targetPlanId: "target" };
    const result = await makeController(repos).copy("old", req({ body }), res);
    assert.deepEqual(result, { obj: {}, status: 401 });
    assert.equal(repos.position.save.mock.callCount(), 0);
  });

  it("returns 404 when the target plan does not exist", async () => {
    repos.plan.load = mock.fn(async (_c: string, planId: string) => planId === "target" ? null : { id: "old", serviceDate: new Date("2026-09-20") });
    const body = { ministryId: "m1", serviceDate: "2026-09-27", copyMode: "positions", targetPlanId: "target" };
    const result = await makeController(repos).copy("old", req({ body }), res);
    assert.deepEqual(result, { obj: {}, status: 404 });
    assert.equal(repos.plan.save.mock.callCount(), 0);
  });

  it("copies people as new requests and leaves declined people behind", async () => {
    repos.assignment.loadByPlanId = mock.fn(async () => [
      { id: "a1", churchId: "c1", positionId: "pos1", personId: "per1", status: "Accepted", notified: new Date("2026-09-10"), autofillRunId: "run1", confirmationWorkflowId: "wf1" },
      { id: "a2", churchId: "c1", positionId: "pos1", personId: "per2", status: "Declined", notified: new Date("2026-09-10"), declineReason: "Away" }
    ]);
    const body = { name: "Next Sunday", ministryId: "m1", serviceDate: "2026-09-27", copyMode: "all" };
    await makeController(repos).copy("old", req({ body }), res);
    const saved = repos.assignment.save.mock.calls.map((c) => c.arguments[0]);
    assert.equal(saved.length, 1);
    const [copy] = saved as Record<string, unknown>[];
    assertObjectContains(copy, { churchId: "c1", personId: "per1", status: "Unconfirmed" });
    assert.notEqual(copy.positionId, "pos1");
    for (const key of ["id", "notified", "autofillRunId", "confirmationWorkflowId", "declineReason"]) assert.equal(copy[key], undefined, key);
  });
});

// Issue #1201: "Show volunteer names on signup page" was saved on the plan but the
// signup page had no way to learn who already signed up for each position.
describe("PlanController.getSignupVolunteers", () => {
  let repos: MockRepos;
  let loadPeople: Fn;

  beforeEach(() => {
    loadPeople = mock.fn(async () => [{ id: "per1", displayName: "Emily Davis" }, { id: "per2", displayName: "Donald Clark" }]);
    getMembershipModuleGateway.mock.mockImplementation(() => ({ loadPeople }));
    repos = {
      plan: { load: mock.fn(async () => ({ id: "pla1", showVolunteerNames: true })) },
      position: {
        loadByPlanId: mock.fn(async () => [
          { id: "pos1", planId: "pla1", name: "Coffee Host", allowSelfSignup: true },
          { id: "pos2", planId: "pla1", name: "Greeter", allowSelfSignup: true },
          { id: "pos3", planId: "pla1", name: "Worship Leader", allowSelfSignup: false }
        ])
      },
      assignment: {
        loadByPlanId: mock.fn(async () => [
          { id: "a1", positionId: "pos1", personId: "per1", status: "Accepted" },
          { id: "a2", positionId: "pos2", personId: "per2", status: "Declined" },
          { id: "a3", positionId: "pos3", personId: "per2", status: "Accepted" }
        ])
      }
    };
  });

  it("returns signed-up names per self-signup position when the plan opts in", async () => {
    const result = await makeController(repos).getSignupVolunteers("pla1", req({}), res);
    assertCalledWith(repos.plan.load, "c1", "pla1");
    assert.deepEqual(result, [{ positionId: "pos1", names: ["Emily Davis"] }, { positionId: "pos2", names: [] }]);
  });

  it("returns nothing when the plan has volunteer names turned off", async () => {
    repos.plan.load = mock.fn(async () => ({ id: "pla1", showVolunteerNames: false }));
    const result = await makeController(repos).getSignupVolunteers("pla1", req({}), res);
    assert.deepEqual(result, []);
    assert.equal(loadPeople.mock.callCount(), 0);
  });

  it("returns nothing for a plan outside the caller's church", async () => {
    repos.plan.load = mock.fn(async () => null);
    const result = await makeController(repos).getSignupVolunteers("pla1", req({}), res);
    assert.deepEqual(result, []);
  });
});

// Issue #1707: the Serving Teams roster resolved names through the directory-filtered people
// lookup, so members without View People lost assigned Guests. The roster lookup is plan-scoped.
describe("PlanController.getPlanPeople", () => {
  let repos: MockRepos;
  let loadPeople: Fn;

  beforeEach(() => {
    loadPeople = mock.fn(async () => [{ id: "per1", displayName: "John Smith", photo: "p1.png" }, { id: "per2", displayName: "Ryan Lee", photo: null }]);
    getMembershipModuleGateway.mock.mockImplementation(() => ({ loadPeople }));
    repos = {
      plan: { load: mock.fn(async () => ({ id: "pla1" })) },
      assignment: {
        loadByPlanId: mock.fn(async () => [
          { id: "a1", positionId: "pos1", personId: "per1", status: "Accepted" },
          { id: "a2", positionId: "pos2", personId: "per2", status: "Unconfirmed" },
          { id: "a3", positionId: "pos2", personId: "per3", status: "Declined" },
          { id: "a4", positionId: "pos3", personId: "per1", status: "Accepted" }
        ])
      }
    };
  });

  it("returns every non-declined assignee without a people permission", async () => {
    const result = await makeController(repos).getPlanPeople("pla1", req({}), res);
    assertCalledWith(loadPeople, "c1", ["per1", "per2"]);
    assert.deepEqual(result, [{ id: "per1", displayName: "John Smith", photo: "p1.png" }, { id: "per2", displayName: "Ryan Lee", photo: null }]);
  });

  it("returns nothing for a plan outside the caller's church", async () => {
    repos.plan.load = mock.fn(async () => null);
    const result = await makeController(repos).getPlanPeople("pla1", req({}), res);
    assert.deepEqual(result, []);
    assert.equal(loadPeople.mock.callCount(), 0);
  });
});

// Issue #1241: a church can limit the volunteer signup list to the next week of each plan type.
describe("PlanController.getSignupPlans", () => {
  let repos: MockRepos;
  let loadSetting: Fn;

  function makeAnonController() {
    const controller = makeController(repos);
    controller.actionWrapperAnon = async (_req, _res, action) => action();
    return controller;
  }

  beforeEach(() => {
    repos = {
      plan: {
        loadSignupPlans: mock.fn(async () => [
          { id: "a1", planTypeId: "typeA", ministryId: "m1", serviceDate: new Date("2026-10-18") },
          { id: "b1", planTypeId: "typeB", ministryId: "m2", serviceDate: new Date("2026-10-19") },
          { id: "a2", planTypeId: "typeA", ministryId: "m1", serviceDate: new Date("2026-10-25") }
        ])
      },
      position: { loadByPlanIds: mock.fn(async () => [{ id: "pos1", planId: "a1", allowSelfSignup: true }]) },
      assignment: { loadByPlanIds: mock.fn(async () => []) },
      time: { loadByPlanIds: mock.fn(async () => []) }
    };
    loadSetting = mock.fn(async (): Promise<string | null> => null);
    getMembershipModuleGateway.mock.mockImplementation(() => ({ loadSetting }));
  });

  it("returns every upcoming plan when the setting is off", async () => {
    const result = (await makeAnonController().getSignupPlans("c1", req({}), res)) as { plan: Plan }[];
    assert.deepEqual(result.map((r) => r.plan.id), ["a1", "b1", "a2"]);
  });

  it("keeps only the earliest plan of each plan type when volunteerSignupNextOnly is on", async () => {
    loadSetting.mock.mockImplementation(async () => "true");
    const result = (await makeAnonController().getSignupPlans("c1", req({}), res)) as { plan: Plan }[];
    assertCalledWith(loadSetting, "c1", "volunteerSignupNextOnly");
    assert.deepEqual(result.map((r) => r.plan.id), ["a1", "b1"]);
    assertCalledWith(repos.position.loadByPlanIds, "c1", ["a1", "b1"]);
  });
});


describe("PlanController confirmation workflow authorization", () => {
  it("denies issuance before calling the workflow runtime", async () => {
    PlanAuth.canEditPlan.mock.mockImplementationOnce(async () => false);
    const result = await makeController({}).issueRequests("otherPlan", req({ body: {} }), res);
    assert.deepEqual(result, { obj: {}, status: 401 });
    assert.equal(AssignmentWorkflowHelper.issuePlan.mock.callCount(), 0);
  });
  it("passes the authenticated church and scoped plan to issuance", async () => {
    PlanAuth.canEditPlan.mock.mockImplementationOnce(async () => true);
    AssignmentWorkflowHelper.issuePlan.mock.mockImplementationOnce(async () => ({ issued: 1 }));
    const repos = {};
    assert.deepEqual(await makeController(repos).issueRequests("plan1", req({ body: { churchId: "forged" } }), res), { issued: 1 });
    assertCalledWith(AssignmentWorkflowHelper.issuePlan, "c1", "plan1", repos);
  });
});

describe("PlanController volunteer requests", () => {
  it("refuses someone who cannot edit the plan", async () => {
    PlanAuth.canEditPlan.mock.mockImplementationOnce(async () => false);
    assert.deepEqual(await makeController({}).sendRequests("otherPlan", req({ body: {} }), res), { obj: {}, status: 401 });
    assert.equal(VolunteerRequestHelper.send.mock.callCount(), 0);
  });

  it("lets a plan editor send them, and passes on nothing from the request body", async () => {
    VolunteerRequestHelper.send.mock.mockImplementationOnce(async () => ({ sent: 1, failed: [], unsaved: [] }));
    const repos = {};
    const body = { peopleIds: ["stranger"], message: "Anything", churchId: "forged" };
    assert.deepEqual(await makeController(repos).sendRequests("plan1", req({ body }), res), { sent: 1, failed: [], unsaved: [] });
    assertCalledWith(VolunteerRequestHelper.send, "c1", "plan1", "p1", repos);
  });
});
