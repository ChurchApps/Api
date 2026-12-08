import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
mock.module("../DoingBaseController.js", { exports: { DoingBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../helpers/index.js", { exports: { EventTriggerHelper: {}, ExecutionHelper: {}, RuleEngine: { runScheduled: mock.fn() } } });
mock.module("../../../../shared/helpers/index.js", { exports: { Permissions: {} } });

const { WorkflowTriggerController } = await import("../WorkflowTriggerController.js");

describe("WorkflowTriggerController.keyMatches", () => {
  it("matches only the exact internal key", () => {
    assert.equal(WorkflowTriggerController.keyMatches("secret", "secret"), true);
    assert.equal(WorkflowTriggerController.keyMatches("secreT", "secret"), false);
    assert.equal(WorkflowTriggerController.keyMatches("", "secret"), false);
    assert.equal(WorkflowTriggerController.keyMatches(undefined, "secret"), false);
  });
});
