/** Tests auto-scheduling algorithm: rotation, blockouts, max-per-month, household preferences, auto-replacement. */
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import { isDeepStrictEqual } from "node:util";
import type { AutofillContext } from "../PlanHelper.js";
import type { Repos } from "../../repositories/Repos.js";
import type { Assignment, BlockoutDate, Plan, PlanItem, Position, SchedulingPreference, Time } from "../../models/index.js";
import { assertCalledWith } from "../../../../__tests__/assertHelpers.js";

mock.module("../../../../shared/helpers/Environment.js", { exports: { Environment: {} } });
const AssignmentWorkflowHelper = { workflowType: "assignmentConfirmation", issuePlan: mock.fn(), stopIfResolved: mock.fn(async () => false), processPending: mock.fn(async () => 0) };
mock.module("../AssignmentWorkflowHelper.js", { exports: { AssignmentWorkflowHelper } });

mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: { shortId: () => "id" + Math.random().toString(36).slice(2, 8) } } });

const loadGroupMemberPersonIdsMock = mock.fn();
const loadHouseholdPeopleMock = mock.fn(async () => []);
const loadGroupLeaderPersonIdsMock = mock.fn();
const loadPeopleMock = mock.fn();
const loadChurchMock = mock.fn();
mock.module("../../../../shared/modules/index.js", {
  exports: {
    getMembershipModuleGateway: () => ({
      loadGroupMemberPersonIds: loadGroupMemberPersonIdsMock,
      loadHouseholdPeople: loadHouseholdPeopleMock,
      loadGroupLeaderPersonIds: loadGroupLeaderPersonIdsMock,
      loadPeople: loadPeopleMock,
      loadChurch: loadChurchMock
    })
  }
});

const notifyMock = mock.fn(async (..._args: unknown[]): Promise<void> => undefined);
mock.module("../../../../shared/helpers/NotificationService.js", { exports: { NotificationService: { createNotifications: notifyMock } } });

mock.module("../../../../shared/infrastructure/index.js", { exports: { RepoManager: { getRepos: mock.fn() } } });
mock.module("../../repositories/index.js", { exports: { Repos: class {} } });

const { PlanHelper } = await import("../PlanHelper.js");

type Fn = ReturnType<typeof mock.fn>;
// A repo method replaced by a mock.fn, typed as the mock.
const m = (f: unknown) => f as Fn;
// jest.clearAllMocks(): forget the calls of the module-level mocks, keep their implementations.
const clearAllMocks = () => [
  AssignmentWorkflowHelper.issuePlan, AssignmentWorkflowHelper.stopIfResolved, AssignmentWorkflowHelper.processPending, loadGroupMemberPersonIdsMock, loadHouseholdPeopleMock, loadGroupLeaderPersonIdsMock, loadPeopleMock, loadChurchMock, notifyMock
].forEach((f) => f.mock.resetCalls());

type FakeRepos = { [K in keyof Repos]?: { [M in keyof Repos[K]]?: Repos[K][M] extends (...args: infer A) => unknown ? (...args: A) => unknown : Repos[K][M] } };
const asRepos = (fake: FakeRepos) => fake as Repos;

const daysFromNow = (n: number) => {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() + n);
  return d;
};

const SERVICE_DATE = daysFromNow(7);

function baseContext(overrides: Partial<AutofillContext> = {}): AutofillContext {
  return {
    plan: { id: "plan1", churchId: "c1", serviceDate: SERVICE_DATE },
    positions: [{ id: "pos1", churchId: "c1", planId: "plan1", categoryName: "Band", name: "Vocals", count: 1, groupId: "g1" }],
    assignments: [],
    blockoutDates: [],
    teams: [{ positionId: "pos1", personIds: ["p1", "p2", "p3"] }],
    lastServed: [],
    assignmentsOnSameDate: [],
    ...overrides
  };
}

describe("PlanHelper.computeAssignments", () => {
  it("fills open slots in least-recently-served order, never-served first", () => {
    const ctx = baseContext({
      positions: [{ id: "pos1", churchId: "c1", count: 2 } as Position],
      lastServed: [
        { personId: "p1", serviceDate: daysFromNow(-7) },
        { personId: "p2", serviceDate: daysFromNow(-28) }
      ]
    });
    const result = PlanHelper.computeAssignments(ctx);
    assert.deepEqual(result.map((a) => a.personId), ["p3", "p2"]);
    assert.equal(result.every((a) => a.status === "Unconfirmed"), true);
  });

  it("only excludes blockouts that overlap the service date", () => {
    const ctx = baseContext({
      teams: [{ positionId: "pos1", personIds: ["p1", "p2"] }],
      lastServed: [{ personId: "p2", serviceDate: daysFromNow(-7) }],
      blockoutDates: [
        { personId: "p1", startDate: daysFromNow(5), endDate: daysFromNow(9) }, // overlaps -> excluded
        { personId: "p2", startDate: daysFromNow(20), endDate: daysFromNow(22) } // future, no overlap -> eligible
      ]
    });
    const result = PlanHelper.computeAssignments(ctx);
    assert.deepEqual(result.map((a) => a.personId), ["p2"]);
  });

  it("excludes people already serving in another plan that day, unless they declined it", () => {
    const ctx = baseContext({
      teams: [{ positionId: "pos1", personIds: ["p1", "p2"] }],
      lastServed: [{ personId: "p2", serviceDate: daysFromNow(-7) }],
      assignmentsOnSameDate: [
        { personId: "p1", positionId: "x1", status: "Accepted" },
        { personId: "p2", positionId: "x2", status: "Declined" }
      ]
    });
    const result = PlanHelper.computeAssignments(ctx);
    assert.deepEqual(result.map((a) => a.personId), ["p2"]);
  });

  it("treats a declined slot as unfilled but never re-picks the decliner", () => {
    const ctx = baseContext({
      assignments: [{ id: "a1", positionId: "pos1", personId: "p1", status: "Declined" }],
      lastServed: [
        { personId: "p1", serviceDate: daysFromNow(-60) },
        { personId: "p2", serviceDate: daysFromNow(-30) },
        { personId: "p3", serviceDate: daysFromNow(-7) }
      ]
    });
    const result = PlanHelper.computeAssignments(ctx);
    assert.deepEqual(result.map((a) => a.personId), ["p2"]);
  });

  it("skips volunteers already at their max-per-month preference", () => {
    const ctx = baseContext({
      teams: [{ positionId: "pos1", personIds: ["p1", "p2"] }],
      lastServed: [{ personId: "p2", serviceDate: daysFromNow(-7) }],
      preferences: [{ personId: "p1", maxPerMonth: 2 }],
      monthServeCounts: [{ personId: "p1", count: 2 }]
    });
    const result = PlanHelper.computeAssignments(ctx);
    assert.deepEqual(result.map((a) => a.personId), ["p2"]);
  });

  it("prefers a volunteer whose preferred time matches over one who mismatches, even if longer-rested", () => {
    const ctx = baseContext({
      teams: [{ positionId: "pos1", personIds: ["p1", "p2"] }],
      times: [{ id: "t1", displayName: "First Service", startTime: new Date(SERVICE_DATE.getTime() + 9 * 3600000) } as Time],
      // p2 longer rested but prefers a different time
      lastServed: [{ personId: "p2", serviceDate: daysFromNow(-60) }],
      preferences: [
        { personId: "p1", preferredTimes: "9:00 am" },
        { personId: "p2", preferredTimes: "11:00 am" }
      ]
    });
    const result = PlanHelper.computeAssignments(ctx);
    assert.deepEqual(result.map((a) => a.personId), ["p1"]);
  });

  it("treats no time preference the same as a match", () => {
    const ctx = baseContext({
      teams: [{ positionId: "pos1", personIds: ["p1", "p2"] }],
      times: [{ id: "t1", displayName: "First Service" } as Time],
      lastServed: [
        { personId: "p1", serviceDate: daysFromNow(-30) },
        { personId: "p2", serviceDate: daysFromNow(-60) }
      ],
      preferences: [{ personId: "p1", preferredTimes: "First Service" }]
    });
    // p2 has no preference and rested longer -> wins on last-served.
    assert.deepEqual(PlanHelper.computeAssignments(ctx).map((a) => a.personId), ["p2"]);
  });

  it("household 'apart': won't schedule someone whose household member already serves that day", () => {
    const ctx = baseContext({
      teams: [{ positionId: "pos1", personIds: ["p1", "p2"] }],
      lastServed: [{ personId: "p2", serviceDate: daysFromNow(-7) }],
      assignmentsOnSameDate: [{ personId: "spouse1", positionId: "x1", status: "Accepted" }],
      householdPeople: [
        { id: "p1", householdId: "h1" },
        { id: "spouse1", householdId: "h1" }
      ],
      preferences: [{ personId: "p1", householdScheduling: "apart" }]
    });
    assert.deepEqual(PlanHelper.computeAssignments(ctx).map((a) => a.personId), ["p2"]);
  });

  it("household 'together': prefers someone whose household member already serves that day", () => {
    const ctx = baseContext({
      teams: [{ positionId: "pos1", personIds: ["p1", "p2"] }],
      // p1 served recently; p2 never
      lastServed: [{ personId: "p1", serviceDate: daysFromNow(-7) }],
      assignmentsOnSameDate: [{ personId: "spouse1", positionId: "x1", status: "Accepted" }],
      householdPeople: [
        { id: "p1", householdId: "h1" },
        { id: "spouse1", householdId: "h1" }
      ],
      preferences: [{ personId: "p1", householdScheduling: "together" }]
    });
    assert.deepEqual(PlanHelper.computeAssignments(ctx).map((a) => a.personId), ["p1"]);
  });

  it("never double-books a person across positions and fills scarce positions first", () => {
    const ctx = baseContext({
      positions: [
        { id: "pos1", churchId: "c1", count: 1 } as Position,
        { id: "pos2", churchId: "c1", count: 1 } as Position
      ],
      teams: [
        { positionId: "pos1", personIds: ["p1", "p2"] },
        { positionId: "pos2", personIds: ["p1"] } // only p1 can fill pos2
      ]
    });
    const result = PlanHelper.computeAssignments(ctx);
    const byPosition = Object.fromEntries(result.map((a) => [a.positionId, a.personId]));
    assert.equal(byPosition.pos2, "p1");
    assert.equal(byPosition.pos1, "p2");
  });

  it("does not fill positions that are already full", () => {
    const ctx = baseContext({ assignments: [{ id: "a1", positionId: "pos1", personId: "p1", status: "Accepted" }] });
    assert.deepEqual(PlanHelper.computeAssignments(ctx), []);
  });
});

describe("PlanHelper.matchesPreferredTime", () => {
  const times = [{ displayName: "First Service", startTime: new Date(2026, 5, 14, 9, 0) } as Time];

  it("returns null with no preference", () => {
    assert.equal(PlanHelper.matchesPreferredTime(undefined, times), null);
    assert.equal(PlanHelper.matchesPreferredTime("  ", times), null);
  });

  it("matches on display name, case-insensitively", () => {
    assert.equal(PlanHelper.matchesPreferredTime("first service", times), true);
  });

  it("matches on start time in several formats", () => {
    assert.equal(PlanHelper.matchesPreferredTime("9:00 am", times), true);
    assert.equal(PlanHelper.matchesPreferredTime("9:00", times), true);
    assert.equal(PlanHelper.matchesPreferredTime("09:00", times), true);
  });

  it("returns false when no token matches", () => {
    assert.equal(PlanHelper.matchesPreferredTime("11:00 am", times), false);
  });

  it("matches if any comma-separated token matches", () => {
    assert.equal(PlanHelper.matchesPreferredTime("11:00 am, first", times), true);
  });
});

describe("PlanHelper.autofill", () => {
  it("stamps assignments with the run id and records it on the plan for undo", async () => {
    const saved: Assignment[] = [];
    const repos = asRepos({
      assignment: { save: mock.fn(async (a: Assignment) => { saved.push(a); return a; }) },
      plan: { updateLastAutofillRunId: mock.fn(async (): Promise<void> => undefined) }
    });
    const created = await PlanHelper.autofill(baseContext(), "run123", repos);
    assert.equal(created.length, 1);
    assert.equal(saved[0].autofillRunId, "run123");
    assertCalledWith(m(repos.plan.updateLastAutofillRunId), "c1", "plan1", "run123");
  });

  it("does not record a run when nothing was assigned", async () => {
    const repos = asRepos({
      assignment: { save: mock.fn() },
      plan: { updateLastAutofillRunId: mock.fn() }
    });
    const ctx = baseContext({ teams: [{ positionId: "pos1", personIds: [] }] });
    const created = await PlanHelper.autofill(ctx, "run123", repos);
    assert.deepEqual(created, []);
    assert.equal(m(repos.plan.updateLastAutofillRunId).mock.callCount(), 0);
  });
});

describe("PlanHelper.autoReplaceDeclined", () => {
  function buildRepos(plan: Plan, position: Position, assignments: Assignment[] = []) {
    const saved: Assignment[] = [];
    const repos = asRepos({
      position: { load: mock.fn(async () => position) },
      plan: { load: mock.fn(async () => plan) },
      assignment: {
        loadByPlanId: mock.fn(async () => assignments),
        loadLastServed: mock.fn(async (): Promise<{ personId: string; serviceDate: Date }[]> => []),
        loadByServiceDate: mock.fn(async (): Promise<Assignment[]> => []),
        loadMonthServeCounts: mock.fn(async (): Promise<{ personId: string; count: number }[]> => []),
        save: mock.fn(async (a: Assignment) => { saved.push(a); return a; })
      },
      blockoutDate: { loadUpcoming: mock.fn(async (): Promise<BlockoutDate[]> => []) },
      time: { loadByPlanId: mock.fn(async (): Promise<Time[]> => []) },
      schedulingPreference: { loadByPersonIds: mock.fn(async (): Promise<SchedulingPreference[]> => []) }
    });
    return { repos, saved };
  }

  const declined = { id: "a1", churchId: "c1", positionId: "pos1", personId: "p1", status: "Declined" };
  const position = { id: "pos1", churchId: "c1", planId: "plan1", name: "Vocals", count: 1, groupId: "g1" };

  beforeEach(() => {
    clearAllMocks();
    loadGroupMemberPersonIdsMock.mock.mockImplementation(async () => ["p1", "p2"]);
    loadHouseholdPeopleMock.mock.mockImplementation(async () => []);
  });

  it("creates and notifies a replacement, skipping the decliner", async () => {
    const plan = { id: "plan1", churchId: "c1", name: "Sunday", serviceDate: SERVICE_DATE, autoReplaceOnDecline: true };
    const { repos, saved } = buildRepos(plan, position, [declined]);
    const created = await PlanHelper.autoReplaceDeclined("c1", declined, repos);
    assert.deepEqual(created.map((a) => a.personId), ["p2"]);
    assert.equal(saved[0].status, "Unconfirmed");
    assert.ok(saved[0].notified instanceof Date);
    // toHaveBeenCalledWith(["p2"], "c1", "assignment", "plan1", expect.stringContaining("Vocals"))
    assert.ok(notifyMock.mock.calls.some(({ arguments: a }) => a.length === 8 && isDeepStrictEqual(a[7], { includeParents: true }) && isDeepStrictEqual(a.slice(0, 4), [["p2"], "c1", "assignment", "plan1"]) && typeof a[4] === "string" && a[4].includes("Vocals")));
  });

  it("issues replacements as fresh confirmation cases on an opted-in published plan", async () => {
    const plan = { id: "plan1", churchId: "c1", name: "Sample Service", serviceDate: SERVICE_DATE, autoReplaceOnDecline: true, confirmationWorkflowId: "wf1" };
    const { repos, saved } = buildRepos(plan, position, [declined]);
    await PlanHelper.autoReplaceDeclined("c1", declined, repos);
    assert.equal(saved[0].notified, undefined);
    assertCalledWith(AssignmentWorkflowHelper.issuePlan, "c1", "plan1", repos);
    assert.equal(notifyMock.mock.callCount(), 0); // The confirmation workflow owns the app alert and messages.
  });

  it("does nothing when the plan has not opted in", async () => {
    const plan = { id: "plan1", churchId: "c1", serviceDate: SERVICE_DATE, autoReplaceOnDecline: false };
    const { repos } = buildRepos(plan, position, [declined]);
    assert.deepEqual(await PlanHelper.autoReplaceDeclined("c1", declined, repos), []);
  });

  it("does nothing for past plans", async () => {
    const plan = { id: "plan1", churchId: "c1", serviceDate: daysFromNow(-7), autoReplaceOnDecline: true };
    const { repos } = buildRepos(plan, position, [declined]);
    assert.deepEqual(await PlanHelper.autoReplaceDeclined("c1", declined, repos), []);
  });

  it("holds the notification when the plan is penciled in (prepared)", async () => {
    const plan = { id: "plan1", churchId: "c1", serviceDate: SERVICE_DATE, autoReplaceOnDecline: true, prepared: true };
    const { repos, saved } = buildRepos(plan, position, [declined]);
    const created = await PlanHelper.autoReplaceDeclined("c1", declined, repos);
    assert.equal(created.length, 1);
    assert.equal(notifyMock.mock.callCount(), 0);
    assert.equal(saved[0].notified, undefined);
  });
});

describe("PlanHelper.notifyLeadersOfResponse", () => {
  const position = { id: "pos1", churchId: "c1", planId: "plan1", name: "Usher" };
  const plan = { id: "plan1", churchId: "c1", ministryId: "min1", name: "Sunday AM", serviceDate: SERVICE_DATE };
  const accepted = { id: "a1", churchId: "c1", positionId: "pos1", personId: "vol1", status: "Accepted" };

  const buildRepos = (p: Plan = plan, pos: Position = position): FakeRepos => ({
    position: { load: mock.fn(async () => pos) },
    plan: { load: mock.fn(async () => p) }
  });

  beforeEach(() => {
    clearAllMocks();
    loadGroupLeaderPersonIdsMock.mock.mockImplementation(async () => ["leader1", "leader2", "vol1"]);
    loadPeopleMock.mock.mockImplementation(async () => [{ id: "vol1", displayName: "Jane Doe" }]);
    loadChurchMock.mock.mockImplementation(async () => ({ subDomain: "demo", name: "Demo Church" }));
  });

  it("alerts the ministry leaders, excluding the responder, with name/role/plan/response", async () => {
    await PlanHelper.notifyLeadersOfResponse("c1", accepted, buildRepos() as Repos);
    assertCalledWith(loadGroupLeaderPersonIdsMock, "c1", "min1");
    assert.equal(notifyMock.mock.callCount(), 1);
    const [ids, churchId, contentType, contentId, message] = notifyMock.mock.calls[0].arguments as [string[], string, string, string, string];
    assert.deepEqual(ids, ["leader1", "leader2"]);
    assert.equal(churchId, "c1");
    assert.equal(contentType, "assignment");
    assert.equal(contentId, "plan1");
    assert.ok(message.includes("Jane Doe"));
    assert.ok(message.includes("accepted"));
    assert.ok(message.includes("Usher"));
    assert.ok(message.includes("Sunday AM"));
  });

  it("says 'declined' for a declined response", async () => {
    await PlanHelper.notifyLeadersOfResponse("c1", { ...accepted, status: "Declined" }, buildRepos() as Repos);
    assert.ok((notifyMock.mock.calls[0].arguments[4] as string).includes("declined"));
  });

  it("adds the volunteer's decline reason as plain text", async () => {
    await PlanHelper.notifyLeadersOfResponse("c1", { ...accepted, status: "Declined", declineReason: "Out of town <b>that</b> week" }, buildRepos() as Repos);
    assert.match((notifyMock.mock.calls[0].arguments[4] as string), /declined serving as Usher for Sunday AM.*\. Reason: Out of town <b>that<\/b> week$/);
  });

  it("leaves the reason out of an accepted response", async () => {
    await PlanHelper.notifyLeadersOfResponse("c1", { ...accepted, declineReason: "stale" }, buildRepos() as Repos);
    assert.ok(!(notifyMock.mock.calls[0].arguments[4] as string).includes("Reason"));
  });

  it("links the leader notification to the real plan route, not the non-existent /my/plans", async () => {
    await PlanHelper.notifyLeadersOfResponse("c1", accepted, buildRepos() as Repos);
    assert.equal((notifyMock.mock.calls[0].arguments[5] as string), "https://demo.b1.church/mobile/plans/plan1");
  });

  it("does nothing when the plan has no ministry", async () => {
    await PlanHelper.notifyLeadersOfResponse("c1", accepted, buildRepos({ ...plan, ministryId: undefined }) as Repos);
    assert.equal(loadGroupLeaderPersonIdsMock.mock.callCount(), 0);
    assert.equal(notifyMock.mock.callCount(), 0);
  });

  it("does nothing when the only leader is the responder", async () => {
    loadGroupLeaderPersonIdsMock.mock.mockImplementation(async () => ["vol1"]);
    await PlanHelper.notifyLeadersOfResponse("c1", accepted, buildRepos() as Repos);
    assert.equal(notifyMock.mock.callCount(), 0);
  });
});

describe("PlanHelper.attachAssignees", () => {
  it("labels positioned items with their non-declined assignees, nested items included", async () => {
    const loadByPlanId = mock.fn(async () => [
      { positionId: "pos1", personId: "p1", status: "Accepted" },
      { positionId: "pos2", personId: "p2", status: "Unconfirmed" },
      { positionId: "pos2", personId: "p3", status: "Accepted" },
      { positionId: "pos2", personId: "p4", status: "Declined" }
    ]);
    loadPeopleMock.mock.mockImplementation(async () => [{ id: "p1", displayName: "Jane Smith" }, { id: "p2", displayName: "Bob Jones" }, { id: "p3", displayName: "Amy Lee" }]);
    const tree: PlanItem[] = [
      { id: "i1", positionId: "pos1", children: [{ id: "i2", positionId: "pos2" }] },
      { id: "i3" },
      { id: "i4", positionId: "pos9" }
    ];
    await PlanHelper.attachAssignees("c1", "plan1", tree, asRepos({ assignment: { loadByPlanId } }));
    assert.equal(tree[0].assignees, "Jane Smith");
    assert.equal(tree[0].children[0].assignees, "Bob Jones, Amy Lee");
    assert.equal(tree[1].assignees, undefined);
    assert.equal(tree[2].assignees, undefined);
    assertCalledWith(loadPeopleMock, "c1", ["p1", "p2", "p3"]);
  });

  it("skips the queries when no item has a position", async () => {
    const loadByPlanId = mock.fn();
    await PlanHelper.attachAssignees("c1", "plan1", [{ id: "i1" }], asRepos({ assignment: { loadByPlanId } }));
    assert.equal(loadByPlanId.mock.callCount(), 0);
  });
});

describe("PlanHelper.loadPickerContext", () => {
  const serviceDate = new Date("2026-12-06T00:00:00Z");
  const makeRepos = (position: Partial<Position> | null) => ({
    position: { load: mock.fn(async () => position) },
    plan: { load: mock.fn(async () => ({ id: "plan1", serviceDate })) },
    assignment: {
      loadLastServed: mock.fn(async () => [{ personId: "p2", serviceDate: new Date("2026-11-22") }]),
      loadSameDayForPeople: mock.fn(async () => [{ personId: "p3", planId: "plan2", planName: "Evening", positionName: "Vocals" }])
    }
  });

  beforeEach(() => { loadGroupMemberPersonIdsMock.mock.resetCalls(); loadGroupMemberPersonIdsMock.mock.mockImplementation(async () => ["p2", "p3"]); });

  it("reads last-served and same-day rows for the position's team, scoped to the church, in one query each", async () => {
    const repos = makeRepos({ id: "pos1", planId: "plan1", groupId: "team1" });
    const result = await PlanHelper.loadPickerContext("c1", "pos1", repos as unknown as Repos);
    assertCalledWith(repos.position.load, "c1", "pos1");
    assertCalledWith(repos.plan.load, "c1", "plan1");
    assertCalledWith(loadGroupMemberPersonIdsMock, "c1", "team1");
    assert.equal(repos.assignment.loadLastServed.mock.callCount(), 1);
    assertCalledWith(repos.assignment.loadLastServed, "c1", { personIds: ["p2", "p3"], before: serviceDate });
    assert.equal(repos.assignment.loadSameDayForPeople.mock.callCount(), 1);
    assertCalledWith(repos.assignment.loadSameDayForPeople, "c1", serviceDate, ["p2", "p3"], "pos1");
    assert.deepEqual(result.sameDay, [{ personId: "p3", planId: "plan2", planName: "Evening", positionName: "Vocals" }]);
    assert.equal(result.lastServed.length, 1);
  });

  it("returns nothing for a position with no team or from another church", async () => {
    for (const position of [{ id: "pos1", planId: "plan1" }, null]) {
      const repos = makeRepos(position);
      assert.deepEqual(await PlanHelper.loadPickerContext("c1", "pos1", repos as unknown as Repos), { lastServed: [], sameDay: [] });
      assert.equal(repos.assignment.loadLastServed.mock.callCount(), 0);
    }
    assert.equal(loadGroupMemberPersonIdsMock.mock.callCount(), 0);
  });
});
