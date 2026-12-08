import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { isDeepStrictEqual } from "node:util";
import type { Task } from "../../models/index.js";
import type { Repos } from "../../repositories/Repos.js";
import type { CardData, HistoryEntry } from "../CardData.js";
import { callArgs } from "../../../../__tests__/assertHelpers.js";

const createNotifications = mock.fn();
mock.module("../AssignmentWorkflowHelper.js", { exports: { AssignmentWorkflowHelper: {} } });
mock.module("@churchapps/apihelper", { exports: { DateHelper: {} } });
mock.module("../../../../shared/helpers/NotificationService.js", { exports: { NotificationService: { createNotifications } } });
mock.module("../ConjunctionHelper.js", { exports: { ConjunctionHelper: {} } });
mock.module("../StepActionHelper.js", {
  exports: {
    StepActionHelper: {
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

// Reassigning a card leaves a line in its history so the hand-off is visible later.
describe("WorkflowHelper.reassign", () => {
  const buildRepos = () => {
    const fake: FakeRepos = { task: { save: mock.fn(async (t: Task) => t) } };
    return fake as Repos;
  };
  const history = (task: Task) => (task.data ? (JSON.parse(task.data) as CardData).history.map((h: HistoryEntry) => h.message) : []);

  it("records who the card moved from and to", async () => {
    const card: Task = { id: "t1", churchId: "c1", workflowId: "w1", assignedToType: "person", assignedToId: "p1", assignedToLabel: "Donald Clark" };
    const result = await WorkflowHelper.reassign(card, { type: "person", id: "p2", label: "Carol Clark" }, buildRepos());
    assert.equal(result.assignedToId, "p2");
    assert.deepEqual(history(result), ["Reassigned from Donald Clark to Carol Clark"]);
  });

  it("says unassigned when the card had no assignee", async () => {
    const card: Task = { id: "t1", churchId: "c1", workflowId: "w1" };
    const result = await WorkflowHelper.reassign(card, { type: "person", id: "p2", label: "Carol Clark" }, buildRepos());
    assert.deepEqual(history(result), ["Reassigned from unassigned to Carol Clark"]);
  });

  it("adds nothing when the assignee does not change", async () => {
    const card: Task = { id: "t1", churchId: "c1", workflowId: "w1", assignedToType: "person", assignedToId: "p1", assignedToLabel: "Donald Clark" };
    const result = await WorkflowHelper.reassign(card, { type: "person", id: "p1", label: "Donald Clark" }, buildRepos());
    assert.deepEqual(history(result), []);
  });

  it("notifies someone else who is given the card", async () => {
    createNotifications.mock.resetCalls();
    const card: Task = { id: "t1", churchId: "c1", workflowId: "w1" };
    await WorkflowHelper.reassign(card, { type: "person", id: "p2", label: "Carol Clark" }, buildRepos(), "p1");
    // toHaveBeenCalledWith(["p2"], "c1", "task", "t1", expect.any(String))
    assert.ok(callArgs(createNotifications).some((a) => a.length === 5 && isDeepStrictEqual(a.slice(0, 4), [["p2"], "c1", "task", "t1"]) && typeof a[4] === "string"), JSON.stringify(callArgs(createNotifications)));
  });

  it("stays quiet when people assign the card to themselves", async () => {
    createNotifications.mock.resetCalls();
    const card: Task = { id: "t1", churchId: "c1", workflowId: "w1" };
    await WorkflowHelper.reassign(card, { type: "person", id: "p2", label: "Carol Clark" }, buildRepos(), "p2");
    assert.equal(createNotifications.mock.callCount(), 0);
  });
});
