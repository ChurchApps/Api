import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { assertCalledWith } from "../../../../__tests__/assertHelpers.js";
import type { Repos } from "../../repositories/Repos.js";
import type { TaskRepo } from "../../repositories/TaskRepo.js";
import type { Task, WorkflowTrigger } from "../../models/index.js";

// getGivingModuleGateway: a stub for a name the loaded files import (Jest left it undefined).
mock.module("../../../../shared/modules/index.js", { exports: { getMembershipModuleGateway: () => ({}), getGivingModuleGateway: undefined } });
mock.module("../../repositories/index.js", { exports: { Repos: class {} } });
mock.module("../WorkflowHelper.js", { exports: { WorkflowHelper: {} } });
mock.module("../ConjunctionHelper.js", { exports: { ConjunctionHelper: {} } });

const { ExecutionHelper } = await import("../ExecutionHelper.js");

// Issue #1370: "Add again after their card is closed" lets a person get a new card once
// their old one on the board is closed, but never two open cards at the same time.
describe("ExecutionHelper.existingCardForSubject", () => {
  const openCard = { id: "t-open", status: "Open" };
  const closedCard = { id: "t-closed", status: "Closed" };

  const reposWith = (anyCard: Task | null, openOnlyCard: Task | null) => {
    const task: Partial<TaskRepo> = {
      loadBySubjectInWorkflow: mock.fn(async () => anyCard),
      loadOpenBySubjectInWorkflow: mock.fn(async () => openOnlyCard)
    };
    return { task } as Repos & { task: { loadOpenBySubjectInWorkflow: ReturnType<typeof mock.fn> } };
  };

  // allowRepeatAfterClose may arrive as a raw MySQL bit(1) Buffer.
  const trigger = (extra: { allowRepeatAfterClose?: boolean | Buffer | null }) => ({ churchId: "c1", workflowId: "w1", oncePerSubject: true, ...extra }) as WorkflowTrigger;

  it("an open card still blocks a new one when repeat after close is on", async () => {
    const repos = reposWith(openCard, openCard);
    const card = await ExecutionHelper.existingCardForSubject(trigger({ allowRepeatAfterClose: true }), "person", "p1", repos);
    assert.deepEqual(card, openCard);
    assertCalledWith(repos.task.loadOpenBySubjectInWorkflow, "c1", "w1", "person", "p1");
  });

  it("a closed card no longer blocks when repeat after close is on", async () => {
    const repos = reposWith(closedCard, null);
    const card = await ExecutionHelper.existingCardForSubject(trigger({ allowRepeatAfterClose: true }), "person", "p1", repos);
    assert.equal(card, null);
  });

  it("a closed card still blocks when repeat after close is off", async () => {
    const repos = reposWith(closedCard, null);
    const card = await ExecutionHelper.existingCardForSubject(trigger({ allowRepeatAfterClose: false }), "person", "p1", repos);
    assert.deepEqual(card, closedCard);
    assert.equal(repos.task.loadOpenBySubjectInWorkflow.mock.callCount(), 0);
  });

  it("treats a missing flag and a bit(1) zero as off", async () => {
    for (const flag of [undefined, null, Buffer.from([0])]) {
      const repos = reposWith(closedCard, null);
      assert.deepEqual(await ExecutionHelper.existingCardForSubject(trigger({ allowRepeatAfterClose: flag }), "person", "p1", repos), closedCard);
    }
    const repos = reposWith(closedCard, null);
    assert.equal(await ExecutionHelper.existingCardForSubject(trigger({ allowRepeatAfterClose: Buffer.from([1]) }), "person", "p1", repos), null);
  });
});
