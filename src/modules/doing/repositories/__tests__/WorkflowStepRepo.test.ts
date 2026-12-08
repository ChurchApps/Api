import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type { WorkflowStep } from "../../models/index.js";
const getDb = mock.fn();
mock.module("../../db/index.js", { exports: { getDb } });
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: { shortId: () => "gen" } } });

const { WorkflowStepRepo } = await import("../WorkflowStepRepo.js");

describe("WorkflowStepRepo expectedResponseDays", () => {
  it("clears the stored due days when an update leaves them out", async () => {
    const updated: Partial<WorkflowStep>[] = [];
    const updateChain = { set: (v: Partial<WorkflowStep>) => { updated.push(v); return { where: () => ({ where: () => ({ execute: async (): Promise<void> => undefined }) }) }; } };
    getDb.mock.mockImplementation(() => ({ updateTable: () => updateChain }));

    await new WorkflowStepRepo().save({ id: "s1", churchId: "c1", workflowId: "w1", name: "Greet", sort: 1 });

    assert.ok(Object.hasOwn(updated[0], "expectedResponseDays"));
    assert.equal(updated[0].expectedResponseDays, null);
  });
});

describe("WorkflowStepRepo instructions", () => {
  const captureUpdate = () => {
    const updated: Partial<WorkflowStep>[] = [];
    const updateChain = { set: (v: Partial<WorkflowStep>) => { updated.push(v); return { where: () => ({ where: () => ({ execute: async (): Promise<void> => undefined }) }) }; } };
    getDb.mock.mockImplementation(() => ({ updateTable: () => updateChain }));
    return updated;
  };

  it("saves the step instructions", async () => {
    const updated = captureUpdate();
    await new WorkflowStepRepo().save({ id: "s1", churchId: "c1", workflowId: "w1", name: "Call", sort: 1, instructions: "Ask how their first visit went." });
    assert.equal(updated[0].instructions, "Ask how their first visit went.");
  });

  it("clears instructions left blank", async () => {
    const updated = captureUpdate();
    await new WorkflowStepRepo().save({ id: "s1", churchId: "c1", workflowId: "w1", name: "Call", sort: 1, instructions: "" });
    assert.equal(updated[0].instructions, null);
  });
});
