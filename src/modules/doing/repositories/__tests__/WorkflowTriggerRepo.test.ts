import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type { WorkflowTrigger } from "../../models/index.js";
import { assertContainsEqual } from "../../../../__tests__/assertHelpers.js";

// withDoingConnection and DateHelper: stubs for names the loaded files import (Jest left them undefined).
const getDb = mock.fn((): unknown => undefined);
mock.module("../../db/index.js", { exports: { getDb, withDoingConnection: undefined } });
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: { shortId: () => "gen" }, DateHelper: undefined } });

const { WorkflowTriggerRepo } = await import("../WorkflowTriggerRepo.js");
const { TaskRepo } = await import("../TaskRepo.js");

describe("WorkflowTriggerRepo allowRepeatAfterClose", () => {
  const repo = new WorkflowTriggerRepo();

  it("writes the flag on create (default off) and on update", async () => {
    const inserted: Partial<WorkflowTrigger>[] = [];
    const updated: Partial<WorkflowTrigger>[] = [];
    const insertChain = { values: (v: Partial<WorkflowTrigger>) => { inserted.push(v); return { execute: async () => undefined }; } };
    const updateChain = { set: (v: Partial<WorkflowTrigger>) => { updated.push(v); return { where: () => ({ where: () => ({ execute: async () => undefined }) }) }; } };
    getDb.mock.mockImplementation(() => ({ insertInto: () => insertChain, updateTable: () => updateChain }));

    await repo.save({ churchId: "c1", name: "Returning visitor", workflowId: "w1" });
    await repo.save({ churchId: "c1", name: "Returning visitor", workflowId: "w1", allowRepeatAfterClose: true });
    await repo.save({ id: "t1", churchId: "c1", name: "Returning visitor", workflowId: "w1", allowRepeatAfterClose: true });

    assert.equal(inserted[0].allowRepeatAfterClose, false);
    assert.equal(inserted[1].allowRepeatAfterClose, true);
    assert.equal(updated[0].allowRepeatAfterClose, true);
  });
});

describe("TaskRepo.loadOpenBySubjectInWorkflow", () => {
  it("ignores closed cards", async () => {
    const wheres: [string, string, unknown][] = [];
    interface SelectChain { selectAll: () => SelectChain; where: (col: string, op: string, val: unknown) => SelectChain; executeTakeFirst: () => Promise<undefined> }
    const chain: SelectChain = {
      selectAll: () => chain,
      where: (col: string, op: string, val: unknown) => { wheres.push([col, op, val]); return chain; },
      executeTakeFirst: async () => undefined
    };
    getDb.mock.mockImplementation(() => ({ selectFrom: () => chain }));

    const result = await new TaskRepo().loadOpenBySubjectInWorkflow("c1", "w1", "person", "p1");

    assert.equal(result, null);
    for (const expected of [["workflowId", "=", "w1"], ["associatedWithId", "=", "p1"], ["status", "<>", "Closed"]]) assertContainsEqual(wheres, expected);
  });
});
