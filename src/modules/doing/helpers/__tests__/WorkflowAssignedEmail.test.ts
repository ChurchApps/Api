import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type { Task } from "../../models/index.js";
import type { Repos } from "../../repositories/Repos.js";
import type { CardData } from "../CardData.js";
import { callArgs } from "../../../../__tests__/assertHelpers.js";

const createNotifications = mock.fn();
const loadChurch = mock.fn(async (): Promise<unknown> => ({ id: "c1", name: "Grace Community", subDomain: "grace", timeZone: "America/Chicago" }));
mock.module("../AssignmentWorkflowHelper.js", { exports: { AssignmentWorkflowHelper: { stopIfResolved: async () => false } } });
mock.module("@churchapps/apihelper", { exports: { DateHelper: {} } });
mock.module("../../../../shared/helpers/NotificationService.js", { exports: { NotificationService: { createNotifications } } });
mock.module("../../../../shared/helpers/AppUrlHelper.js", { exports: { AppUrlHelper: { b1AppUrl: (sd: string) => `https://${sd}.b1.church` } } });
mock.module("../../../../shared/modules/index.js", { exports: { getMembershipModuleGateway: () => ({ loadChurch }) } });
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

const { WorkflowHelper } = await import("../WorkflowHelper.js");

type EmailOptions = { emailImmediate?: boolean; churchAuthored?: boolean; deliveryTitle?: string; emailByPerson?: Record<string, { subject: string; html: string }> };

const buildRepos = () => ({
  task: { save: async (t: Task) => t },
  workflow: { load: async () => ({ id: "w1", name: "New Member Follow-up" }) },
  workflowStep: { load: async () => ({ id: "s1", name: "First Call" }) }
}) as unknown as Repos;

const card = (extra: Partial<Task> = {}): Task => ({
  id: "t1",
  churchId: "c1",
  workflowId: "w1",
  stepId: "s1",
  title: "Follow up",
  associatedWithLabel: "Donald Clark",
  dateCreated: new Date("2026-03-02T15:00:00Z"),
  dueDate: new Date("2026-03-09T15:00:00Z"),
  ...extra
});

const lastCall = () => {
  const calls = callArgs(createNotifications);
  assert.equal(calls.length, 1, JSON.stringify(calls));
  return calls[0];
};

// Assigning a card to someone else emails them the card details with a link straight to the card.
describe("WorkflowHelper assignment email", () => {
  beforeEach(() => {
    createNotifications.mock.resetCalls();
    loadChurch.mock.resetCalls();
  });

  it("sends the new assignee a detailed email at once with an Open card link", async () => {
    await WorkflowHelper.reassign(card(), { type: "person", id: "p2", label: "Carol Clark" }, buildRepos(), "p1");
    const args = lastCall();
    assert.deepEqual(args.slice(0, 4), [["p2"], "c1", "task", "t1"]);
    assert.equal(args[5], undefined);
    const options = args[7] as EmailOptions;
    assert.equal(options?.emailImmediate, true);
    assert.equal(options.churchAuthored, undefined);
    const email = options.emailByPerson?.p2;
    assert.ok(email, "email for the assignee");
    assert.equal(email.subject, "Card assigned: Donald Clark");
    for (const text of [
      "Donald Clark", "New Member Follow-up", "First Call", "March 2, 2026", "March 9, 2026", "Carol Clark", "Open card", "https://grace.b1.church/mobile/myTasks?task=t1"
    ]) {
      assert.ok(email.html.includes(text), `html should include ${text}: ${email.html}`);
    }
  });

  it("escapes card values", async () => {
    await WorkflowHelper.reassign(card({ associatedWithLabel: "<b>Donald</b>" }), { type: "person", id: "p2", label: "Carol Clark" }, buildRepos(), "p1");
    const html = (lastCall()[7] as EmailOptions).emailByPerson?.p2.html || "";
    assert.ok(html.includes("&lt;b&gt;Donald&lt;/b&gt;"));
    assert.ok(!html.includes("<b>Donald"));
  });

  it("leaves out the Due row when the card has no due date", async () => {
    await WorkflowHelper.reassign(card({ dueDate: undefined }), { type: "person", id: "p2", label: "Carol Clark" }, buildRepos(), "p1");
    const html = (lastCall()[7] as EmailOptions).emailByPerson?.p2.html || "";
    assert.ok(!html.includes(">Due<"), html);
  });

  it("sends nothing when people assign the card to themselves", async () => {
    await WorkflowHelper.reassign(card(), { type: "person", id: "p2", label: "Carol Clark" }, buildRepos(), "p2");
    assert.equal(createNotifications.mock.callCount(), 0);
  });

  it("keeps the plain notice when the assignee does not change", async () => {
    await WorkflowHelper.reassign(card({ assignedToType: "person", assignedToId: "p2", assignedToLabel: "Carol Clark" }), { type: "person", id: "p2", label: "Carol Clark" }, buildRepos(), "p1");
    assert.equal((lastCall()[7] as EmailOptions | undefined)?.emailImmediate, undefined);
  });

  it("falls back to the plain notice when the church cannot be loaded", async () => {
    loadChurch.mock.mockImplementationOnce(async () => { throw new Error("db down"); });
    await WorkflowHelper.reassign(card(), { type: "person", id: "p2", label: "Carol Clark" }, buildRepos(), "p1");
    assert.equal((lastCall()[7] as EmailOptions | undefined)?.emailImmediate, undefined);
  });

  it("emails the step's default assignee when a card enters the step", async () => {
    const task = card();
    await WorkflowHelper.onStepEnter(task, { workflowId: "w1", name: "First Call", defaultAssignToType: "person", defaultAssignToId: "p3", defaultAssignToLabel: "Grace Clark" }, buildRepos(), 0, true);
    const options = lastCall()[7] as EmailOptions;
    assert.equal(options?.emailImmediate, true);
    const html = options.emailByPerson?.p3.html || "";
    assert.ok(html.includes("First Call") && html.includes("Grace Clark") && html.includes("/mobile/myTasks?task=t1"), html);
  });
});
