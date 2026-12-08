import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import type { Repos } from "../../repositories/Repos.js";
import type { TaskRepo } from "../../repositories/TaskRepo.js";
import type { Task, WorkflowTrigger } from "../../models/index.js";
const mockLoadPeople = mock.fn();
const mockGetPeopleIds = mock.fn();
mock.module("../../../../shared/modules/index.js", { exports: { getMembershipModuleGateway: () => ({ loadPeople: mockLoadPeople }), getGivingModuleGateway: undefined } });
mock.module("../../repositories/index.js", { exports: { Repos: class {} } });
mock.module("../WorkflowHelper.js", { exports: { WorkflowHelper: {} } });
mock.module("../ConjunctionHelper.js", { exports: { ConjunctionHelper: { getPeopleIdsForTrigger: (...args: unknown[]) => mockGetPeopleIds(...args) } } });

const { ExecutionHelper } = await import("../ExecutionHelper.js");

// Issue #1374: "On a schedule" rules honour "Only once per person" the same way event rules do.
describe("ExecutionHelper.runScheduledRule with Only once per person", () => {
  const openCard = { id: "t-open", status: "Open", associatedWithId: "p1" };
  const closedCard = { id: "t-closed", status: "Closed", associatedWithId: "p1" };
  let started: string[];

  const reposWith = (anyCard: Task | null, openOnlyCard: Task | null) => {
    const task: Partial<TaskRepo> = {
      // Nothing yet in this period, so only the once-per-person check can skip p1.
      loadByTriggerIdContent: mock.fn(async () => []),
      loadBySubjectInWorkflow: mock.fn((_c: string, _w: string, _t: string, id: string) => Promise.resolve(id === "p1" ? anyCard : null)),
      loadOpenBySubjectInWorkflow: mock.fn((_c: string, _w: string, _t: string, id: string) => Promise.resolve(id === "p1" ? openOnlyCard : null))
    };
    return { task } as Repos;
  };

  const rule = (extra: Partial<WorkflowTrigger>): WorkflowTrigger => ({ id: "r1", churchId: "c1", workflowId: "w1", triggerKind: "schedule", recurs: "weekly", ...extra });

  beforeEach(() => {
    started = [];
    mockGetPeopleIds.mock.mockImplementation(async () => ["p1", "p2"]);
    mockLoadPeople.mock.mockImplementation((_c: string, ids: string[]) => Promise.resolve(ids.map((id) => ({ id, displayName: id }))));
    mock.method(ExecutionHelper, "startAndAttempt", async (_t: unknown, subject: { id: string }) => { started.push(subject.id); return undefined; });
  });

  afterEach(() => mock.restoreAll());

  it("does not add a card for someone who still has an open one", async () => {
    const result = await ExecutionHelper.runScheduledRule(rule({ oncePerSubject: true, allowRepeatAfterClose: true }), reposWith(openCard, openCard));
    assert.deepEqual(started, ["p2"]);
    assert.deepEqual(result, { created: 1, skipped: 1 });
  });

  it("adds again after the card is closed when repeat after close is on", async () => {
    const result = await ExecutionHelper.runScheduledRule(rule({ oncePerSubject: true, allowRepeatAfterClose: true }), reposWith(closedCard, null));
    assert.deepEqual(started, ["p1", "p2"]);
    assert.deepEqual(result, { created: 2, skipped: 0 });
  });

  it("a closed card still blocks when repeat after close is off", async () => {
    const result = await ExecutionHelper.runScheduledRule(rule({ oncePerSubject: true, allowRepeatAfterClose: false }), reposWith(closedCard, null));
    assert.deepEqual(started, ["p2"]);
    assert.deepEqual(result, { created: 1, skipped: 1 });
  });

  it("with the switch off only the per-period check applies", async () => {
    const repos = reposWith(openCard, openCard);
    const result = await ExecutionHelper.runScheduledRule(rule({ oncePerSubject: false }), repos);
    assert.deepEqual(started, ["p1", "p2"]);
    assert.deepEqual(result, { created: 2, skipped: 0 });
    assert.equal((repos.task.loadBySubjectInWorkflow as unknown as ReturnType<typeof mock.fn>).mock.callCount(), 0);
  });
});
