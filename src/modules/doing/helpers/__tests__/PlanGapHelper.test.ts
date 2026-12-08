import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type { Repos } from "../../repositories/index.js";
import { assertCalledWith } from "../../../../__tests__/assertHelpers.js";

const loadPeople = mock.fn(async (_c: string, ids: string[]) => ids.map((id) => ({ id, displayName: id === "P2" ? "Ann Lee" : "Bo Kim" })));
mock.module("../../../../shared/modules/index.js", { exports: { getMembershipModuleGateway: () => ({ loadPeople }) } });
mock.module("../../../../shared/infrastructure/RepoManager.js", { exports: { RepoManager: { getRepos: mock.fn() } } });
mock.module("../../../../shared/helpers/Environment.js", { exports: { Environment: { b1AdminRoot: "https://admin.example.org/" } } });

const { PlanGapHelper } = await import("../PlanGapHelper.js");

type LoadMock = ReturnType<typeof mock.fn<(...args: unknown[]) => Promise<unknown>>>;

const positions = [
  { id: "drums", name: "Drums", categoryName: "Band", count: 1 },
  { id: "vocals", name: "Vocals", categoryName: "Band", count: 3 },
  { id: "keys", name: "Keys", categoryName: "Band", count: 1 }
];

const makeRepos = (assignments: { positionId: string; personId: string; status: string }[]) => ({
  plan: { load: mock.fn(async () => ({ id: "PL1", name: "Sunday <AM>", serviceDate: new Date("2026-12-06T12:00:00Z") })) },
  position: { loadByPlanId: mock.fn(async (..._args: unknown[]) => positions) },
  assignment: { loadByPlanId: mock.fn(async (..._args: unknown[]) => assignments) }
}) as unknown as Repos & { position: { loadByPlanId: LoadMock }; assignment: { loadByPlanId: LoadMock } };

describe("PlanGapHelper", () => {
  beforeEach(() => loadPeople.mock.resetCalls());

  it("finds unfilled positions (declines don't count) and unconfirmed people, scoped to the church and plan", async () => {
    const repos = makeRepos([
      { positionId: "drums", personId: "P1", status: "Declined" },
      { positionId: "vocals", personId: "P2", status: "Unconfirmed" },
      { positionId: "keys", personId: "P3", status: "Accepted" }
    ]);
    const gaps = await PlanGapHelper.load("CH1", "PL1", repos);
    assertCalledWith(repos.position.loadByPlanId, "CH1", "PL1");
    assertCalledWith(repos.assignment.loadByPlanId, "CH1", "PL1");
    assert.deepEqual(gaps.unfilled, [
      { positionName: "Drums", categoryName: "Band", open: 1 },
      { positionName: "Vocals", categoryName: "Band", open: 2 }
    ]);
    assert.deepEqual(gaps.unconfirmed, [{ personId: "P2", name: "Ann Lee", positionName: "Vocals" }]);
    assert.equal(PlanGapHelper.hasGaps(gaps), true);
    assert.equal(PlanGapHelper.summary("Sunday", gaps), "Scheduling gaps for Sunday. Unfilled: Drums, Vocals (2). Unconfirmed: Ann Lee");
  });

  it("reports no gaps when every spot is filled and confirmed", async () => {
    const repos = makeRepos([
      { positionId: "drums", personId: "P1", status: "Accepted" },
      { positionId: "vocals", personId: "P2", status: "Accepted" },
      { positionId: "vocals", personId: "P4", status: "Accepted" },
      { positionId: "vocals", personId: "P5", status: "Accepted" },
      { positionId: "keys", personId: "P3", status: "Accepted" }
    ]);
    const gaps = await PlanGapHelper.load("CH1", "PL1", repos);
    assert.equal(PlanGapHelper.hasGaps(gaps), false);
    assert.equal(loadPeople.mock.callCount(), 0);
    assert.deepEqual(await PlanGapHelper.buildEmails("CH1", "PL1", ["L1"], repos), {});
  });

  it("builds one escaped email per leader with a link to the plan in B1Admin", async () => {
    const repos = makeRepos([{ positionId: "vocals", personId: "P2", status: "Unconfirmed" }]);
    const emails = await PlanGapHelper.buildEmails("CH1", "PL1", ["L1", "L2"], repos);
    assert.deepEqual(Object.keys(emails), ["L1", "L2"]);
    assert.equal(emails.L1.subject, "Scheduling gaps: Sunday <AM>");
    assert.ok(emails.L1.html.includes("Sunday &lt;AM&gt;"));
    assert.ok(emails.L1.html.includes("Band: Drums (1 open)"));
    assert.ok(emails.L1.html.includes("Ann Lee (Vocals)"));
    assert.ok(emails.L1.html.includes("href=\"https://admin.example.org/serving/plans/PL1\""));
    assert.equal(emails.L2.html, emails.L1.html);
  });
});
