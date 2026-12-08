import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import type { Task, WorkflowStep, WorkflowStepAction, WorkflowStepRoute } from "../../models/index.js";
import type { Repos } from "../../repositories/Repos.js";
import { assertCalledWith } from "../../../../__tests__/assertHelpers.js";

mock.module("../AssignmentWorkflowHelper.js", { exports: { AssignmentWorkflowHelper: { workflowType: "assignmentConfirmation" } } });
mock.module("@churchapps/apihelper", { exports: { DateHelper: { addDays: (d: Date, n: number) => new Date(d.getTime() + n * 86400000) } } });
mock.module("../../../../shared/helpers/NotificationService.js", { exports: { NotificationService: { createNotifications: mock.fn() } } });
mock.module("../ConjunctionHelper.js", { exports: { ConjunctionHelper: {} } });
mock.module("../StepActionHelper.js", { exports: { StepActionHelper: { runActionsForStep: mock.fn(async (): Promise<void> => undefined) } } });
mock.module("../../../../shared/infrastructure/index.js", { exports: { RepoManager: { getRepos: mock.fn() } } });
mock.module("../../repositories/index.js", { exports: { Repos: class {} } });

// In-memory fakes return partial rows, so each repo method may resolve to a partial of what the real one returns.
type Loose<R> = R extends (infer E)[] ? Partial<E>[] : R extends object ? Partial<R> : R;
type FakeRepo<T> = { [K in keyof T]?: T[K] extends (...args: infer A) => Promise<infer R> ? (...args: A) => Promise<Loose<R>> : T[K] };
type FakeRepos = { [K in keyof Repos]?: FakeRepo<Repos[K]> };

const { WorkflowHelper } = await import("../WorkflowHelper.js");

// Issue #1408: adding someone to a workflow they are already open in does not give them a second card.
describe("WorkflowHelper add skips people who already have an open card", () => {
  const step: WorkflowStep = { id: "s1", workflowId: "w1", sort: 1, name: "New" };
  const openCard: Task = { id: "t-open", workflowId: "w1", status: "Open", associatedWithType: "person", associatedWithId: "pDonald" };

  const buildRepos = (openFor: Record<string, Task>) => {
    const mocks = {
      workflow: { load: mock.fn(async () => ({ id: "w1" })) },
      workflowStep: { load: mock.fn(async () => step), loadForWorkflow: mock.fn(async () => [step]) },
      workflowStepAction: { loadForStep: mock.fn(async (): Promise<WorkflowStepAction[]> => []) },
      workflowStepRoute: { loadForStep: mock.fn(async (): Promise<WorkflowStepRoute[]> => []) },
      task: {
        loadMaxSortForStep: mock.fn(async () => 1),
        save: mock.fn(async (t: Task) => ({ ...t, id: "t-" + t.associatedWithId })),
        loadOpenBySubjectInWorkflow: mock.fn(async (_c: string, _w: string, _t: string, id: string) => openFor[id] ?? null)
      }
    };
    const fake: FakeRepos = mocks;
    return fake as Repos & typeof mocks;
  };

  // Step actions are covered in WorkflowActionSteps.test.ts; here only the card count matters.
  beforeEach(() => { mock.method(WorkflowHelper, "onStepEnter", async (): Promise<undefined> => undefined); });
  afterEach(() => mock.restoreAll());

  it("returns the open card instead of adding a second one", async () => {
    const repos = buildRepos({ pDonald: openCard });
    const result = await WorkflowHelper.addToWorkflow("c1", "w1", { type: "person", id: "pDonald", label: "Donald Clark" }, undefined, undefined, repos);
    assertCalledWith(repos.task.loadOpenBySubjectInWorkflow, "c1", "w1", "person", "pDonald");
    assert.equal(result, openCard);
    assert.equal(repos.task.save.mock.callCount(), 0);
  });

  it("adds again when the only card is closed", async () => {
    const repos = buildRepos({});
    const result = await WorkflowHelper.addToWorkflow("c1", "w1", { type: "person", id: "pDonald", label: "Donald Clark" }, undefined, undefined, repos);
    assert.ok(repos.task.save.mock.callCount() > 0);
    assert.equal(result?.id, "t-pDonald");
  });

  it("bulk add skips people with an open card and only returns new cards", async () => {
    const repos = buildRepos({ pDonald: openCard });
    const result = await WorkflowHelper.addPeopleToWorkflow("c1", "w1", [
      { type: "person", id: "pDonald", label: "Donald Clark" },
      { type: "person", id: "pCarol", label: "Carol Clark" }
    ], undefined, undefined, repos);
    assert.deepEqual(result.map((t) => t.associatedWithId), ["pCarol"]);
    assert.deepEqual(new Set(repos.task.save.mock.calls.map((c) => c.arguments[0].associatedWithId)), new Set(["pCarol"]));
  });

  it("leaves trigger adds to the rule's own once-per-person setting", async () => {
    const repos = buildRepos({ pDonald: openCard });
    await WorkflowHelper.addToWorkflow("c1", "w1", { type: "person", id: "pDonald", label: "Donald Clark" }, { type: "system", label: "Trigger" }, "trigger1", repos);
    assert.equal(repos.task.loadOpenBySubjectInWorkflow.mock.callCount(), 0);
    assert.ok(repos.task.save.mock.callCount() > 0);
  });
});
