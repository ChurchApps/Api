import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type { Repos } from "../../repositories/Repos.js";

mock.module("@churchapps/apihelper", { exports: { DateHelper: {} } });
mock.module("../../../../shared/infrastructure/index.js", { exports: { RepoManager: { getRepos: mock.fn() } } });
mock.module("../../repositories/index.js", { exports: { Repos: class {} } });
mock.module("../../../../shared/helpers/NotificationService.js", { exports: { NotificationService: {} } });
mock.module("../ConjunctionHelper.js", { exports: { ConjunctionHelper: {} } });
mock.module("../StepActionHelper.js", { exports: { StepActionHelper: {} } });
mock.module("../AssignmentWorkflowHelper.js", { exports: { AssignmentWorkflowHelper: { workflowType: "assignmentConfirmation" } } });

const { WorkflowHelper } = await import("../WorkflowHelper.js");
const { statusFromError } = await import("../../../../shared/helpers/httpError.js");

// In-memory fakes return partial rows, so each repo method may resolve to a partial of what the real one returns.
type Loose<R> = R extends (infer E)[] ? Partial<E>[] : R extends object ? Partial<R> : R;
type FakeRepo<T> = { [K in keyof T]?: T[K] extends (...args: infer A) => Promise<infer R> ? (...args: A) => Promise<Loose<R>> : T[K] };
type FakeRepos = { [K in keyof Repos]?: FakeRepo<Repos[K]> };

// Production: 5 "Issue serving requests from a plan to use this workflow" 500s on /doing/tasks/addToWorkflow and
// bulkAddToWorkflow. Asking to add people to a plan-driven workflow is a bad request, not a server failure.
describe("WorkflowHelper with an assignment confirmation workflow", () => {
  const fake: FakeRepos = { workflow: { load: mock.fn(async () => ({ id: "wf1", workflowType: "assignmentConfirmation" })) } };
  const repos = fake as Repos;

  it("answers 400 from addToWorkflow", async () => {
    const error = await WorkflowHelper.addToWorkflow("c1", "wf1", { type: "person", id: "p1" }, undefined, undefined, repos).catch((e) => e);
    assert.equal(error.message, "Issue serving requests from a plan to use this workflow");
    assert.equal(statusFromError(error), 400);
  });

  it("answers 400 from addPeopleToWorkflow", async () => {
    const error = await WorkflowHelper.addPeopleToWorkflow("c1", "wf1", [{ type: "person", id: "p1" }], undefined, undefined, repos).catch((e) => e);
    assert.equal(error.message, "Issue serving requests from a plan to use this workflow");
    assert.equal(statusFromError(error), 400);
  });
});
