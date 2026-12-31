import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
mock.module("../DoingBaseController.js", { exports: { DoingBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../helpers/index.js", { exports: { EventTriggerHelper: { invalidate: mock.fn() }, ExecutionHelper: {}, RuleEngine: { runScheduled: mock.fn() } } });
mock.module("../../../../shared/helpers/index.js", { exports: { Permissions: { tasks: { admin: "tasks.admin" }, donations: { view: "donations.view" } } } });

const { WorkflowTriggerController } = await import("../WorkflowTriggerController.js");

describe("WorkflowTriggerController.keyMatches", () => {
  it("matches only the exact internal key", () => {
    assert.equal(WorkflowTriggerController.keyMatches("secret", "secret"), true);
    assert.equal(WorkflowTriggerController.keyMatches("secreT", "secret"), false);
    assert.equal(WorkflowTriggerController.keyMatches("", "secret"), false);
    assert.equal(WorkflowTriggerController.keyMatches(undefined, "secret"), false);
  });
});

// The card names the donor, so a trigger on a stopped or paused recurring gift needs the same access as one on a new gift.
describe("WorkflowTriggerController.save for recurring gift triggers", () => {
  const save = async (eventType: string, access: string[]) => {
    const saveTrigger = mock.fn(async (t: unknown) => t);
    const controller = Object.assign(new WorkflowTriggerController(), {
      repos: { workflowTrigger: { save: saveTrigger, load: mock.fn(async (): Promise<null> => null) } },
      actionWrapper: (_req: unknown, _res: unknown, action: (au: unknown) => unknown) => action({ churchId: "c1", checkAccess: (p: unknown) => access.includes(p as string) })
    });
    const body = [{ name: "Care check-in", triggerKind: "event", eventType, workflowId: "wf1" }];
    const result = await controller.save({ body } as unknown as Parameters<typeof controller.save>[0], {} as Parameters<typeof controller.save>[1]);
    return { result, saved: saveTrigger.mock.callCount() };
  };

  for (const eventType of ["subscription.cancelled", "subscription.paused"]) {
    it(`${eventType} is refused without donations View`, async () => {
      assert.deepEqual(await save(eventType, ["tasks.admin"]), { result: { obj: {}, status: 401 }, saved: 0 });
    });

    it(`${eventType} saves with donations View`, async () => {
      const { result, saved } = await save(eventType, ["tasks.admin", "donations.view"]);
      assert.equal(saved, 1);
      assert.equal((result as { eventType: string }[])[0].eventType, eventType);
    });
  }
});
