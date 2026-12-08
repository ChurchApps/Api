import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type { Task, WorkflowStep, WorkflowStepRoute } from "../../models/index.js";
import type { Repos } from "../../repositories/Repos.js";
import type { CardData, HistoryEntry } from "../CardData.js";
import { callArgs, objectContains } from "../../../../__tests__/assertHelpers.js";

const close = mock.fn(async (_task: Task, _outcome: string, _repos: Repos): Promise<void> => undefined);
const completeHumanFollowup = mock.fn(async (t: Task) => t);
mock.module("../AssignmentWorkflowHelper.js", { exports: { AssignmentWorkflowHelper: { close, completeHumanFollowup } } });
mock.module("@churchapps/apihelper", { exports: { DateHelper: { addDays: (d: Date, n: number) => new Date(d.getTime() + n * 86400000) } } });
mock.module("../../../../shared/helpers/NotificationService.js", { exports: { NotificationService: { createNotifications: mock.fn() } } });
mock.module("../ConjunctionHelper.js", { exports: { ConjunctionHelper: {} } });
mock.module("../StepActionHelper.js", {
  exports: {
    StepActionHelper: {
      runActionsForStep: mock.fn(async (): Promise<void> => undefined),
      appendHistory: (task: Task, message: string) => {
        const data: CardData = task.data ? JSON.parse(task.data) : {};
        data.history = [...(data.history || []), { date: new Date().toISOString(), message }];
        task.data = JSON.stringify(data);
      }
    }
  }
});
mock.module("../../../../shared/infrastructure/index.js", { exports: { RepoManager: { getRepos: mock.fn() } } });
mock.module("../../repositories/index.js", { exports: { Repos: class {} } });

// In-memory fakes return partial rows, so each repo method may resolve to a partial of what the real one returns.
type Loose<R> = R extends (infer E)[] ? Partial<E>[] : R extends object ? Partial<R> : R;
type FakeRepo<T> = { [K in keyof T]?: T[K] extends (...args: infer A) => Promise<infer R> ? (...args: A) => Promise<Loose<R>> : T[K] };
type FakeRepos = { [K in keyof Repos]?: FakeRepo<Repos[K]> };

const { WorkflowHelper } = await import("../WorkflowHelper.js");

// Remove card closes one card without running outcomes, like deleting a workflow does to its cards.
describe("WorkflowHelper.remove", () => {
  beforeEach(() => { close.mock.resetCalls(); completeHumanFollowup.mock.resetCalls(); });

  const buildRepos = (stored: Task) => {
    const mocks = {
      workflowStepRoute: { load: mock.fn(), loadForStep: mock.fn(async (): Promise<WorkflowStepRoute[]> => []) },
      workflowStep: { load: mock.fn(), loadForWorkflow: mock.fn(async (): Promise<WorkflowStep[]> => []) },
      task: {
        save: mock.fn(async (t: Task) => t),
        load: mock.fn(async () => stored),
        withAssignmentLock: mock.fn(async (_c: string, _a: string, fn: () => Promise<unknown>) => { await fn(); })
      }
    };
    const fake: FakeRepos = mocks;
    return fake as Repos & typeof mocks;
  };

  it("closes a plain card and adds a Removed history line", async () => {
    const card: Task = { id: "t1", churchId: "c1", workflowId: "w1", stepId: "s1", status: "Open", snoozedUntil: new Date(), data: JSON.stringify({ history: [{ date: "2026-01-01", message: "Created" }] }) };
    const repos = buildRepos(card);
    const result = await WorkflowHelper.remove(card, repos);
    assert.equal(result.status, "Closed");
    assert.ok(result.dateClosed instanceof Date);
    assert.equal(result.snoozedUntil, null);
    assert.equal(result.stepId, "s1");
    assert.deepEqual(JSON.parse(result.data).history.map((h: HistoryEntry) => h.message), ["Created", "Removed"]);
    assert.equal(repos.task.save.mock.callCount(), 1);
    assert.equal(repos.workflowStepRoute.load.mock.callCount(), 0);
    assert.equal(repos.workflowStep.load.mock.callCount(), 0);
  });

  it("closes a serving card through AssignmentWorkflowHelper.close under the assignment lock", async () => {
    const card: Task = { id: "t2", churchId: "c1", workflowId: "w1", stepId: "s1", status: "Open", assignmentId: "a1" };
    const repos = buildRepos({ ...card });
    await WorkflowHelper.remove(card, repos);
    // toHaveBeenCalledWith("c1", "a1", expect.any(Function))
    assert.ok(callArgs(repos.task.withAssignmentLock).some((a) => a.length === 3 && a[0] === "c1" && a[1] === "a1" && typeof a[2] === "function"));
    // toHaveBeenCalledWith(expect.objectContaining({ id: "t2" }), "Removed", repos)
    assert.ok(callArgs(close).some((a) => a.length === 3 && objectContains(a[0], { id: "t2" }) && a[1] === "Removed" && a[2] === repos));
    assert.equal(completeHumanFollowup.mock.callCount(), 0);
  });

  it("leaves an already closed serving card alone", async () => {
    const card: Task = { id: "t3", churchId: "c1", status: "Open", assignmentId: "a1" };
    const repos = buildRepos({ ...card, status: "Closed" });
    await WorkflowHelper.remove(card, repos);
    assert.equal(close.mock.callCount(), 0);
  });
});
