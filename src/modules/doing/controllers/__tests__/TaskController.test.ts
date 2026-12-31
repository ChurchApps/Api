import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock, type Mock } from "node:test";
import type express from "express";
import type { AuthenticatedUser, IPermission } from "@churchapps/apihelper";
import type { Task, WorkflowStep } from "../../models/index.js";
import type { Repos } from "../../repositories/index.js";
import { assertCalledWith, assertCalledWithMatching, assertObjectContains } from "../../../../__tests__/assertHelpers.js";

// Untyped jest.fn() equivalents; mocks jest reset with mockReset() are recreated in beforeEach.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyFn = (...args: any[]) => any;
const newMock = (impl: AnyFn = () => undefined) => mock.fn<AnyFn>(impl);

let appendHistory = newMock();
mock.module("../../helpers/StepActionHelper.js", { exports: { StepActionHelper: { appendHistory: (...args: unknown[]) => appendHistory.apply(null, args) } } });
mock.module("../../helpers/AssignmentWorkflowHelper.js", { exports: { AssignmentWorkflowHelper: { workflowType: "assignmentConfirmation", issuePlan: mock.fn(), validateWorkflow: mock.fn(), stopIfResolved: mock.fn(async () => false) } } });

mock.module("../../../../shared/modules/MembershipModuleGateway.js", { exports: { getMembershipModuleGateway: () => ({ loadActFor: async () => [{ id: "kid", name: "Emma" }] }) } });
mock.module("../DoingBaseController.js", { exports: { DoingBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../../../shared/helpers/Permissions.js", { exports: { Permissions: { tasks: { edit: "tasksEdit", view: "tasksView" }, people: { edit: "peopleEdit" }, domain: { admin: "domainAdmin" } } } });
// jest.requireActual: the real TaskAuth, loaded against the mocked Permissions above.
const { TaskAuth } = await import("../../../../shared/helpers/TaskAuth.js");
mock.module("../../../../shared/helpers/index.js", {
  exports: {
    Permissions: { tasks: { edit: "tasksEdit", view: "tasksView" }, people: { edit: "peopleEdit" }, domain: { admin: "domainAdmin" } },
    TaskAuth
  }
});
mock.module("../../../../shared/events/InternalEventBus.js", { exports: { InternalEventBus: { publish: mock.fn() } } });
let loadConversationMock = newMock();
const getMembershipModuleGateway = newMock();
mock.module("../../../../shared/modules/index.js", { exports: { getMembershipModuleGateway, getMessagingModuleGateway: () => ({ loadConversation: (...args: unknown[]) => loadConversationMock(...args) }) } });
let prepareRequest = newMock();
let completeDecision = newMock();
let notifyReviewers = newMock();
let prepareHouseholdEdit = newMock();
let notifyDirectoryReviewers = newMock();
const snooze = mock.fn(async (task: Task, ..._rest: unknown[]) => task);
const reassign = mock.fn(async (task: Task, ..._rest: unknown[]) => task);
mock.module("../../helpers/index.js", {
  exports: {
    WorkflowHelper: { complete: async (task: Task) => task, snooze: (...args: Parameters<typeof snooze>) => snooze.apply(null, args), reassign: (...args: Parameters<typeof reassign>) => reassign.apply(null, args) },
    DirectoryUpdateHelper: { handleDirectoryUpdate: mock.fn(), notifyReviewers: (...args: unknown[]) => notifyDirectoryReviewers.apply(null, args) },
    HouseholdEditHelper: { prepareRequest: (...args: unknown[]) => prepareHouseholdEdit.apply(null, args) },
    AccountDeletionHelper: {
      taskType: "accountDeletion",
      prepareRequest: (...args: unknown[]) => prepareRequest.apply(null, args),
      completeDecision: (...args: unknown[]) => completeDecision.apply(null, args),
      notifyReviewers: (...args: unknown[]) => notifyReviewers.apply(null, args)
    }
  }
});

const { TaskController } = await import("../TaskController.js");

type MockRepos = Record<string, Record<string, Mock<AnyFn>>>;
type JsonOut = { obj: unknown; status: number };
const req = (r: Partial<express.Request>) => r as express.Request;
const res = {} as express.Response;

// Permissions are mocked as plain strings, so access holds those strings.
function makeController(access: unknown[], repos: MockRepos) {
  const controller = new TaskController();
  controller.repos = Object.assign({} as Repos, repos);
  controller.actionWrapper = async (_req, _res, action) =>
    action({ churchId: "c1", personId: "p1", firstName: "Donald", lastName: "Clark", checkAccess: (perm: IPermission) => access.includes(perm) } as AuthenticatedUser);
  return controller;
}

describe("TaskController.save accountDeletion self-service", () => {
  let repos: MockRepos;
  beforeEach(() => {
    prepareRequest = newMock();
    completeDecision = newMock();
    notifyReviewers = newMock(async () => undefined);
    repos = { task: { save: newMock(async (t: Task) => ({ ...t, id: t.id || "new" })), loadForAccountDeletion: newMock(async (): Promise<Task[]> => []), load: newMock() } };
  });

  it("still requires tasks edit for ordinary task creation", async () => {
    const result = await makeController([], repos).save(req({ query: {}, body: [{ title: "x" }] }), res);
    assert.deepEqual(result, { obj: {}, status: 401 });
  });

  it("lets a member without tasks edit file their own deletion request", async () => {
    prepareRequest.mock.mockImplementation(async () => ({}));
    const result = await makeController([], repos).save(req({ query: { type: "accountDeletion" }, body: [{ title: "x" }] }), res);
    assert.equal(prepareRequest.mock.callCount(), 1);
    assert.equal(repos.task.save.mock.callCount(), 1);
    assertCalledWith(repos.task.save, prepareRequest.mock.calls[0].arguments[1]);
    assert.equal(notifyReviewers.mock.callCount(), 1);
    assert.equal((result as unknown[]).length, 1);
  });

  it("returns the existing open request instead of filing a duplicate", async () => {
    repos.task.loadForAccountDeletion.mock.mockImplementation(async () => [{ id: "open1", taskType: "accountDeletion", status: "Open" }]);
    const result = await makeController([], repos).save(req({ query: { type: "accountDeletion" }, body: [{ title: "x" }] }), res);
    assertCalledWith(repos.task.loadForAccountDeletion, "c1", "p1");
    assert.equal(prepareRequest.mock.callCount(), 0);
    assert.equal(repos.task.save.mock.callCount(), 0);
    assert.deepEqual(result, [{ id: "open1", taskType: "accountDeletion", status: "Open" }]);
  });

  it("rejects the request with 400 when no approval group is configured", async () => {
    prepareRequest.mock.mockImplementation(async () => ({ error: "No approval group configured" }));
    const result = (await makeController([], repos).save(req({ query: { type: "accountDeletion" }, body: [{ title: "x" }] }), res)) as JsonOut;
    assert.equal(result.status, 400);
    assert.equal(repos.task.save.mock.callCount(), 0);
  });

  it("does not let staff close an account deletion request through the generic save", async () => {
    repos.task.load.mock.mockImplementation(async () => ({ id: "t1", taskType: "accountDeletion", status: "Open" }));
    const result = (await makeController(["tasksEdit"], repos).save(req({ query: {}, body: [{ id: "t1", status: "Closed" }] }), res)) as JsonOut;
    assert.equal(result.status, 400);
    assert.equal(repos.task.save.mock.callCount(), 0);
  });

  it("lets only a domain admin file a deletion request for someone else", async () => {
    const file = (access: string[]) => makeController(access, repos).save(req({ query: {}, body: [{ taskType: "accountDeletion", associatedWithType: "person", associatedWithId: "p2", status: "Open" }] }), res);
    assert.equal((await file(["tasksEdit", "peopleEdit"]) as JsonOut).status, 400);
    assert.equal(repos.task.save.mock.callCount(), 0);
    await file(["tasksEdit", "domainAdmin"]);
    assert.equal(repos.task.save.mock.callCount(), 1);
  });

  it("keeps the person on an open deletion request when staff edit it", async () => {
    repos.task.load.mock.mockImplementation(async () => ({ id: "t1", taskType: "accountDeletion", status: "Open", associatedWithType: "person", associatedWithId: "p1", associatedWithLabel: "Donald" }));
    await makeController(["tasksEdit"], repos).save(req({ query: {}, body: [{ id: "t1", associatedWithId: "p2", assignedToId: "g2" }] }), res);
    assertObjectContains(repos.task.save.mock.calls[0].arguments[0], { taskType: "accountDeletion", associatedWithId: "p1", assignedToId: "g2" });
  });
});

describe("TaskController.accountDeletionDecision", () => {
  let repos: MockRepos;
  beforeEach(() => {
    completeDecision = newMock();
    repos = { task: { load: newMock(), save: newMock() } };
  });

  it("requires People > Edit", async () => {
    const result = await makeController([], repos).accountDeletionDecision("t1", req({ body: { outcome: "approved" } }), res);
    assert.deepEqual(result, { obj: {}, status: 401 });
    assert.equal(completeDecision.mock.callCount(), 0);
  });

  it("returns 404 when the task is not an open account deletion request", async () => {
    repos.task.load.mock.mockImplementation(async () => ({ id: "t1", taskType: "directoryUpdate", status: "Open" }));
    const result = (await makeController(["peopleEdit"], repos).accountDeletionDecision("t1", req({ body: { outcome: "approved" } }), res)) as JsonOut;
    assert.equal(result.status, 404);
  });

  it("runs completeDecision and returns the closed task", async () => {
    const open = { id: "t1", taskType: "accountDeletion", status: "Open" };
    repos.task.load.mock.mockImplementation(async () => open);
    completeDecision.mock.mockImplementation(async () => ({ task: { ...open, status: "Closed" } }));
    const result = (await makeController(["peopleEdit"], repos).accountDeletionDecision("t1", req({ body: { outcome: "rejected", reason: "legal retention of donation records" } }), res)) as Task;
    assertCalledWith(completeDecision, open, { outcome: "rejected", reason: "legal retention of donation records" }, repos);
    assert.equal(result.status, "Closed");
  });
});

describe("TaskController member directory updates and reads", () => {
  let repos: MockRepos;
  beforeEach(() => {
    repos = { task: { save: newMock(async (t: Task) => ({ ...t, id: t.id || "new" })), load: newMock(), loadForDirectoryUpdate: newMock(async (): Promise<Task[]> => []) } };
  });

  it("pins a member's directory update to their own person", async () => {
    await makeController([], repos).save(req({ query: { type: "directoryUpdate" }, body: [{ associatedWithType: "person", status: "Closed", data: "[]" }] }), res);
    assertCalledWithMatching(repos.task.save, { associatedWithId: "p1", createdById: "p1", status: "Open" });
  });

  it("sends a request about someone else through the household edit checks", async () => {
    prepareHouseholdEdit = newMock(async (_au: unknown, task: Task) => { Object.assign(task, { status: "Open", createdById: "p1", assignedToType: "group", assignedToId: "gApprovers" }); return {}; });
    await makeController([], repos).save(req({ query: { type: "directoryUpdate" }, body: [{ associatedWithType: "person", associatedWithId: "pChild", status: "Closed", data: "[]" }] }), res);
    assert.equal(prepareHouseholdEdit.mock.callCount(), 1);
    assertCalledWithMatching(repos.task.save, { associatedWithId: "pChild", createdById: "p1", status: "Open", assignedToId: "gApprovers" });
  });

  it("saves nothing when the household edit checks refuse", async () => {
    prepareHouseholdEdit = newMock(async () => ({ status: 401 }));
    const result = await makeController([], repos).save(req({ query: { type: "directoryUpdate" }, body: [{ associatedWithType: "person", associatedWithId: "p1", data: "[]" }, { associatedWithType: "person", associatedWithId: "pVictim", data: "[]" }] }), res);
    assert.deepEqual(result, { obj: {}, status: 401 });
    assert.equal(repos.task.save.mock.callCount(), 0);
  });

  it("returns the household edit error message", async () => {
    prepareHouseholdEdit = newMock(async () => ({ status: 400, error: "no approval group" }));
    const result = await makeController([], repos).save(req({ query: { type: "directoryUpdate" }, body: [{ associatedWithId: "pChild", data: "[]" }] }), res);
    assert.deepEqual(result, { obj: { message: "no approval group" }, status: 400 });
    assert.equal(repos.task.save.mock.callCount(), 0);
  });

  it("401s a member directory update that targets an existing task", async () => {
    const result = await makeController([], repos).save(req({ query: { type: "directoryUpdate" }, body: [{ id: "t9", status: "Closed" }] }), res);
    assert.deepEqual(result, { obj: {}, status: 401 });
    assert.equal(repos.task.save.mock.callCount(), 0);
  });

  it("401s reading someone else's task without tasks view", async () => {
    repos.task.load.mock.mockImplementation(async () => ({ id: "t1", associatedWithType: "person", associatedWithId: "p2", assignedToType: "group", assignedToId: "g9" }));
    assert.deepEqual(await makeController([], repos).get("t1", req({}), res), { obj: {}, status: 401 });
    assertObjectContains(await makeController(["tasksView"], repos).get("t1", req({}), res), { id: "t1" });
  });
});

// ChurchAppsSupport#1844: a new profile-change request tells the Directory Approval Group, like account deletion does.
describe("TaskController.save directoryUpdate notifies the approval group", () => {
  let repos: MockRepos;
  beforeEach(() => {
    notifyDirectoryReviewers = newMock(async () => undefined);
    repos = { task: { save: newMock(async (t: Task) => ({ ...t, id: t.id || "new" })), load: newMock(), loadForDirectoryUpdate: newMock(async (): Promise<Task[]> => []) } };
  });

  it("notifies once for a member's own new request", async () => {
    await makeController([], repos).save(req({ query: { type: "directoryUpdate" }, body: [{ associatedWithType: "person", data: "[]" }] }), res);
    assert.equal(notifyDirectoryReviewers.mock.callCount(), 1);
    assertObjectContains(notifyDirectoryReviewers.mock.calls[0].arguments[0], { id: "new", createdById: "p1", status: "Open" });
  });

  it("notifies once for a household edit", async () => {
    prepareHouseholdEdit = newMock(async (_au: unknown, task: Task) => { Object.assign(task, { status: "Open", createdById: "p1", assignedToType: "group", assignedToId: "gApprovers" }); return {}; });
    await makeController([], repos).save(req({ query: { type: "directoryUpdate" }, body: [{ associatedWithType: "person", associatedWithId: "pChild", data: "[]" }] }), res);
    assert.equal(notifyDirectoryReviewers.mock.callCount(), 1);
  });

  it("does not notify when staff approve or close an existing request", async () => {
    repos.task.load.mock.mockImplementation(async () => ({ id: "t1", taskType: "directoryUpdate", status: "Open" }));
    await makeController(["tasksEdit"], repos).save(req({ query: { type: "directoryUpdate" }, body: [{ id: "t1", status: "Closed", data: "[]" }] }), res);
    assert.equal(repos.task.save.mock.callCount(), 1);
    assert.equal(notifyDirectoryReviewers.mock.callCount(), 0);
  });

  it("notifies once when a member files several requests in one save", async () => {
    await makeController([], repos).save(req({ query: { type: "directoryUpdate" }, body: [1, 2, 3].map(() => ({ associatedWithType: "person", data: "[]" })) }), res);
    assert.equal(repos.task.save.mock.callCount(), 3);
    assert.equal(notifyDirectoryReviewers.mock.callCount(), 1);
  });

  it("does not notify again while the member already has a request waiting", async () => {
    repos.task.loadForDirectoryUpdate.mock.mockImplementation(async () => [{ id: "open1", taskType: "directoryUpdate", status: "Open" }]);
    await makeController([], repos).save(req({ query: { type: "directoryUpdate" }, body: [{ associatedWithType: "person", data: "[]" }] }), res);
    assertCalledWith(repos.task.loadForDirectoryUpdate, "c1", "p1");
    assert.equal(repos.task.save.mock.callCount(), 1);
    assert.equal(notifyDirectoryReviewers.mock.callCount(), 0);
  });

  it("does not notify for a new request saved closed", async () => {
    await makeController(["tasksEdit"], repos).save(req({ query: { type: "directoryUpdate" }, body: [{ associatedWithType: "person", associatedWithId: "p2", status: "Closed", data: "[]" }] }), res);
    assert.equal(notifyDirectoryReviewers.mock.callCount(), 0);
  });
});

describe("TaskController.save directoryUpdate identity", () => {
  it("rejects anonymous directory updates", async () => {
    const repos: MockRepos = { task: { save: newMock() } };
    const controller = new TaskController();
    controller.repos = Object.assign({} as Repos, repos);
    controller.actionWrapper = async (_req, _res, action) => action({ churchId: "", personId: "", checkAccess: (_perm: IPermission): boolean => false } as AuthenticatedUser);
    const result = await controller.save(req({ query: { type: "directoryUpdate" }, body: [{ title: "x" }] }), res);
    assert.deepEqual(result, { obj: {}, status: 401 });
    assert.equal(repos.task.save.mock.callCount(), 0);
  });
});

describe("TaskController.moveStep workflow scoping", () => {
  function setup(step: Partial<WorkflowStep>) {
    const repos: MockRepos = {
      task: { load: newMock(async () => ({ id: "t1", churchId: "c1", workflowId: "w1", assignedToType: "person", assignedToId: "p1" })) },
      workflowStep: { load: newMock(async () => step) }
    };
    const controller = makeController(["tasksEdit"], repos);
    controller.canEditCard = () => true;
    return controller;
  }

  it("rejects moving a card to a step in another workflow", async () => {
    const result = (await setup({ id: "s9", workflowId: "w2" }).moveStep("t1", req({ body: { stepId: "s9" } }), res)) as JsonOut;
    assert.equal(result.status, 400);
  });

  it("skips foreign-workflow steps in bulk moves", async () => {
    const result = await setup({ id: "s9", workflowId: "w2" }).bulkMoveStep(req({ body: { ids: ["t1"], stepId: "s9" } }), res);
    assert.deepEqual(result, { updated: [], skipped: ["t1"] });
  });
});

describe("TaskController card snooze and reassign", () => {
  function setup() {
    snooze.mock.resetCalls();
    reassign.mock.resetCalls();
    const repos: MockRepos = { task: { load: newMock(async () => ({ id: "t1", churchId: "c1", workflowId: "w1" })) } };
    const controller = makeController(["tasksEdit"], repos);
    controller.canEditCard = () => true;
    // json is protected on the real base class, so set it as a plain property.
    Object.assign(controller, { json: (obj: unknown, status: number) => ({ obj, status }) });
    return controller;
  }

  it("snoozes until a picked date", async () => {
    await setup().snooze("t1", req({ body: { until: "2099-01-05T06:00:00.000Z" } }), res);
    assert.deepEqual(snooze.mock.calls[0].arguments[1], new Date("2099-01-05T06:00:00.000Z"));
  });

  it("still snoozes for a number of days", async () => {
    await setup().snooze("t1", req({ body: { days: 3 } }), res);
    assert.equal(snooze.mock.calls[0].arguments[1], 3);
  });

  it("rejects a date in the past", async () => {
    const result = (await setup().snooze("t1", req({ body: { until: "2001-01-01T00:00:00.000Z" } }), res)) as JsonOut;
    assert.equal(result.status, 400);
    assert.equal(snooze.mock.callCount(), 0);
  });

  it("passes the signed-in person to reassign", async () => {
    await setup().reassign("t1", req({ body: { assignedToType: "person", assignedToId: "p1", assignedToLabel: "Donald Clark" } }), res);
    assert.equal(reassign.mock.calls[0].arguments[3], "p1");
  });
});

describe("TaskController cards for a parent", () => {
  function setup(assignedToId: string) {
    const loadCardsForPerson = newMock(async () => []);
    const repos: MockRepos = { task: { load: newMock(async () => ({ id: "t1", churchId: "c1", workflowId: "w1", assignedToType: "person", assignedToId })), loadCardsForPerson } };
    const controller = makeController([], repos);
    controller.canEditCard = () => false;
    Object.assign(controller, { json: (obj: unknown, status: number) => ({ obj, status }), httpContext: { user: { details: { tokenType: "session" } } } });
    return { controller, loadCardsForPerson };
  }

  it("lists and completes a child's cards but leaves the other card actions alone", async () => {
    const { controller, loadCardsForPerson } = setup("kid");
    await controller.getMyCards(req({ query: { personId: "kid" } }), res);
    assert.equal(loadCardsForPerson.mock.calls[0].arguments[1], "kid");
    assert.notEqual(((await controller.complete("t1", req({ body: {} }), res)) as JsonOut)?.status, 401);
    assert.equal(((await controller.reassign("t1", req({ body: {} }), res)) as JsonOut).status, 401);
  });

  it("lists the tasks a child was assigned, not the ones they created", async () => {
    const { controller } = setup("kid");
    const loadForPerson = newMock(async () => [{ id: "a", assignedToType: "person", assignedToId: "kid" }, { id: "b", assignedToType: "group", assignedToId: "g1" }]);
    Object.assign(controller.repos.task, { loadForPerson });
    assert.deepEqual(((await controller.getForPerson(req({ query: { personId: "kid" } }), res)) as Task[]).map((t) => t.id), ["a"]);
    assert.equal(((await controller.getForPerson(req({ query: { personId: "stranger" } }), res)) as JsonOut).status, 401);
  });

  it("refuses another person's cards", async () => {
    const { controller, loadCardsForPerson } = setup("stranger");
    assert.equal(((await controller.getMyCards(req({ query: { personId: "stranger" } }), res)) as JsonOut).status, 401);
    assert.equal(((await controller.complete("t1", req({ body: {} }), res)) as JsonOut).status, 401);
    assert.equal(loadCardsForPerson.mock.callCount(), 0);
  });
});

describe("TaskController.setConversation", () => {
  beforeEach(() => {
    loadConversationMock = newMock(async (churchId: string, id: string) => (churchId === "c1" && id === "conv1" ? { id: "conv1", churchId: "c1", contentType: "workflowCard", contentId: "t1" } : null));
  });

  function setup(task: Partial<Task>, canEdit = true) {
    const repos: MockRepos = { task: { load: newMock(async () => task), save: newMock(async (t: Task) => ({ ...t })) } };
    const controller = makeController([], repos);
    controller.canEditCard = () => canEdit;
    return { controller, repos };
  }

  it("links a new conversation to a workflow card", async () => {
    const { controller, repos } = setup({ id: "t1", churchId: "c1", workflowId: "w1", stepId: "s1" });
    const result = (await controller.setConversation("t1", req({ body: { conversationId: "conv1" } }), res)) as Task;
    assertCalledWithMatching(repos.task.save, { id: "t1", conversationId: "conv1" });
    assert.equal(result.conversationId, "conv1");
  });

  it("refuses a conversation that is not this card's notes", async () => {
    loadConversationMock.mock.mockImplementation(async () => ({ id: "conv2", churchId: "c1", contentType: "group", contentId: "g1" }));
    const { controller, repos } = setup({ id: "t1", churchId: "c1", workflowId: "w1", stepId: "s1" });
    const result = (await controller.setConversation("t1", req({ body: { conversationId: "conv2" } }), res)) as JsonOut;
    assert.equal(result.status, 400);
    assert.equal(repos.task.save.mock.callCount(), 0);
  });

  it("refuses another card's notes conversation", async () => {
    loadConversationMock.mock.mockImplementation(async () => ({ id: "conv3", churchId: "c1", contentType: "workflowCard", contentId: "t2" }));
    const { controller, repos } = setup({ id: "t1", churchId: "c1", workflowId: "w1", stepId: "s1" });
    const result = (await controller.setConversation("t1", req({ body: { conversationId: "conv3" } }), res)) as JsonOut;
    assert.equal(result.status, 400);
    assert.equal(repos.task.save.mock.callCount(), 0);
  });

  // Issue #1731: a plain task's assignee starts its notes thread from the member app.
  it("links a new notes conversation to a plain task", async () => {
    loadConversationMock.mock.mockImplementation(async () => ({ id: "conv4", churchId: "c1", contentType: "task", contentId: "t1" }));
    const { controller, repos } = setup({ id: "t1", churchId: "c1", assignedToType: "person", assignedToId: "p1" });
    const result = (await controller.setConversation("t1", req({ body: { conversationId: "conv4" } }), res)) as Task;
    assertCalledWithMatching(repos.task.save, { id: "t1", conversationId: "conv4" });
    assert.equal(result.conversationId, "conv4");
  });

  it("refuses another task's notes conversation on a plain task", async () => {
    loadConversationMock.mock.mockImplementation(async () => ({ id: "conv5", churchId: "c1", contentType: "task", contentId: "t2" }));
    const { controller, repos } = setup({ id: "t1", churchId: "c1" });
    const result = (await controller.setConversation("t1", req({ body: { conversationId: "conv5" } }), res)) as JsonOut;
    assert.equal(result.status, 400);
    assert.equal(repos.task.save.mock.callCount(), 0);
  });

  it("refuses a task-type conversation on a workflow card", async () => {
    loadConversationMock.mock.mockImplementation(async () => ({ id: "conv6", churchId: "c1", contentType: "task", contentId: "t1" }));
    const { controller, repos } = setup({ id: "t1", churchId: "c1", workflowId: "w1", stepId: "s1" });
    const result = (await controller.setConversation("t1", req({ body: { conversationId: "conv6" } }), res)) as JsonOut;
    assert.equal(result.status, 400);
    assert.equal(repos.task.save.mock.callCount(), 0);
  });

  it("keeps the card's existing conversation", async () => {
    const { controller, repos } = setup({ id: "t1", churchId: "c1", workflowId: "w1", stepId: "s1", conversationId: "conv0" });
    const result = (await controller.setConversation("t1", req({ body: { conversationId: "conv1" } }), res)) as Task;
    assert.equal(repos.task.save.mock.callCount(), 0);
    assert.equal(result.conversationId, "conv0");
  });

  it("401s someone who cannot edit the card", async () => {
    const { controller, repos } = setup({ id: "t1", churchId: "c1", workflowId: "w1", stepId: "s1" }, false);
    const result = await controller.setConversation("t1", req({ body: { conversationId: "conv1" } }), res);
    assert.deepEqual(result, { obj: {}, status: 401 });
    assert.equal(repos.task.save.mock.callCount(), 0);
  });
});

// Issue #1227: the person assigned a workflow card needs the phone and email of the
// person the card is about, even without People access.
describe("TaskController.getContact", () => {
  let repos: MockRepos;
  let loadPerson: Mock<AnyFn>;
  const card = { id: "t1", associatedWithType: "person", associatedWithId: "per9", assignedToType: "person", assignedToId: "p1", createdByType: "person", createdById: "p5" };

  beforeEach(() => {
    loadPerson = newMock(async () => ({ id: "per9", householdId: "h1", displayName: "Isaac Turner", firstName: "Isaac", mobilePhone: "555-0101", email: "isaac@example.com", birthDate: new Date("1990-01-01"), membershipStatus: "Guest" }));
    getMembershipModuleGateway.mock.mockImplementation(() => ({ loadPerson }));
    repos = { task: { load: newMock(async () => card) } };
  });

  it("returns only the contact fields to the assignee without tasks view", async () => {
    const result = await makeController([], repos).getContact("t1", req({}), res);
    assertCalledWith(loadPerson, "c1", "per9");
    assert.deepEqual(result, { personId: "per9", displayName: "Isaac Turner", mobilePhone: "555-0101", email: "isaac@example.com" });
  });

  it("rejects an unrelated user without tasks view", async () => {
    repos.task.load.mock.mockImplementation(async () => ({ ...card, assignedToId: "p7" }));
    const result = await makeController([], repos).getContact("t1", req({}), res);
    assert.deepEqual(result, { obj: {}, status: 401 });
    assert.equal(loadPerson.mock.callCount(), 0);
  });

  it("returns nothing for a card that is not about a person", async () => {
    repos.task.load.mock.mockImplementation(async () => ({ ...card, associatedWithType: "group", associatedWithId: "g1" }));
    const result = await makeController([], repos).getContact("t1", req({}), res);
    assert.deepEqual(result, {});
    assert.equal(loadPerson.mock.callCount(), 0);
  });

  it("returns the contact to a tasks view user", async () => {
    repos.task.load.mock.mockImplementation(async () => ({ ...card, assignedToId: "p7" }));
    const result = await makeController(["tasksView"], repos).getContact("t1", req({}), res);
    assert.deepEqual(result, { personId: "per9", displayName: "Isaac Turner", mobilePhone: "555-0101", email: "isaac@example.com" });
  });
});

describe("TaskController.save reassignment history", () => {
  let repos: MockRepos;
  beforeEach(() => {
    appendHistory = newMock();
    repos = { task: { save: newMock(async (t: Task) => t), load: newMock(async (): Promise<Task> => ({ id: "t1", title: "Call", assignedToType: "person", assignedToId: "p1", assignedToLabel: "Donald Clark", data: null })) } };
  });

  it("records a reassignment of a plain task", async () => {
    await makeController(["tasksEdit"], repos).save(req({ query: {}, body: [{ id: "t1", title: "Call", assignedToType: "person", assignedToId: "p2", assignedToLabel: "Carol Clark" }] }), res);
    assert.equal(appendHistory.mock.callCount(), 1);
    assert.equal(appendHistory.mock.calls[0].arguments[1], "Reassigned from Donald Clark to Carol Clark");
    assert.equal(repos.task.save.mock.callCount(), 1);
  });

  it("adds nothing when the assignee is unchanged", async () => {
    await makeController(["tasksEdit"], repos).save(req({ query: {}, body: [{ id: "t1", title: "Renamed", assignedToType: "person", assignedToId: "p1", assignedToLabel: "Donald Clark" }] }), res);
    assert.equal(appendHistory.mock.callCount(), 0);
  });

  it("keeps the stored history when the client sends no data", async () => {
    repos.task.load.mock.mockImplementation(async () => ({ id: "t1", assignedToId: "p1", assignedToLabel: "Donald Clark", data: JSON.stringify({ history: [] }) }));
    await makeController(["tasksEdit"], repos).save(req({ query: {}, body: [{ id: "t1", assignedToId: "p2", assignedToLabel: "Carol Clark" }] }), res);
    assert.equal(appendHistory.mock.calls[0].arguments[0].data, JSON.stringify({ history: [] }));
  });
});

describe("TaskController.save reopen", () => {
  const closedAt = new Date("2026-11-21T09:14:00Z");
  let repos: MockRepos;
  beforeEach(() => {
    repos = {
      task: {
        save: newMock(async (t: Task) => t),
        load: newMock(async () => ({ id: "t1", title: "Call", status: "Closed", dateClosed: closedAt })),
        loadByFollowupKey: newMock(async (): Promise<Task> => null),
        withAssignmentLock: newMock(async (_c: string, _a: string, fn: () => unknown) => fn())
      }
    };
  });

  it("clears the closed date when a plain task is reopened", async () => {
    await makeController(["tasksEdit"], repos).save(req({ query: {}, body: [{ id: "t1", title: "Call", status: "Open" }] }), res);
    assert.equal(repos.task.save.mock.calls[0].arguments[0].dateClosed, null);
  });

  it("clears the closed date when a serving follow-up is reopened", async () => {
    repos.task.load.mock.mockImplementation(async () => ({ id: "t1", title: "Call", status: "Closed", dateClosed: closedAt, assignmentId: "a1" }));
    await makeController(["tasksEdit"], repos).save(req({ query: {}, body: [{ id: "t1", title: "Call", status: "Open" }] }), res);
    assert.equal(repos.task.save.mock.calls[0].arguments[0].dateClosed, null);
  });

  it("keeps the original close time when a closed serving follow-up is edited", async () => {
    repos.task.load.mock.mockImplementation(async () => ({ id: "t1", title: "Call", status: "Closed", dateClosed: closedAt, assignmentId: "a1" }));
    await makeController(["tasksEdit"], repos).save(req({ query: {}, body: [{ id: "t1", title: "Renamed", status: "Closed" }] }), res);
    assert.equal(repos.task.save.mock.calls[0].arguments[0].dateClosed, closedAt);
  });

  it("stamps a close date when an open task is closed", async () => {
    repos.task.load.mock.mockImplementation(async () => ({ id: "t1", title: "Call", status: "Open", dateClosed: null }));
    await makeController(["tasksEdit"], repos).save(req({ query: {}, body: [{ id: "t1", title: "Call", status: "Closed" }] }), res);
    assert.ok(repos.task.save.mock.calls[0].arguments[0].dateClosed instanceof Date);
  });
});

describe("TaskController.delete", () => {
  let repos: MockRepos;
  beforeEach(() => {
    repos = { task: { load: newMock(async () => ({ id: "t1", churchId: "c1", title: "Call", status: "Closed" })), delete: newMock(async (): Promise<void> => undefined) } };
  });

  it("requires tasks edit", async () => {
    const result = await makeController(["tasksView"], repos).delete("t1", req({}), res);
    assert.deepEqual(result, { obj: {}, status: 401 });
    assert.equal(repos.task.delete.mock.callCount(), 0);
  });

  it("deletes an open or closed plain task", async () => {
    const result = await makeController(["tasksEdit"], repos).delete("t1", req({}), res);
    assertCalledWith(repos.task.delete, "c1", "t1");
    assert.deepEqual(result, {});
  });

  it("returns 404 for a missing task", async () => {
    repos.task.load.mock.mockImplementation(async () => null);
    const result = (await makeController(["tasksEdit"], repos).delete("t1", req({}), res)) as JsonOut;
    assert.equal(result.status, 404);
    assert.equal(repos.task.delete.mock.callCount(), 0);
  });

  it("refuses account deletion requests", async () => {
    repos.task.load.mock.mockImplementation(async () => ({ id: "t1", taskType: "accountDeletion", status: "Open" }));
    const result = (await makeController(["tasksEdit"], repos).delete("t1", req({}), res)) as JsonOut;
    assert.equal(result.status, 400);
    assert.equal(repos.task.delete.mock.callCount(), 0);
  });

  it("refuses workflow cards, which use remove", async () => {
    repos.task.load.mock.mockImplementation(async () => ({ id: "t1", workflowId: "w1", status: "Open" }));
    const result = (await makeController(["tasksEdit"], repos).delete("t1", req({}), res)) as JsonOut;
    assert.equal(result.status, 400);
    assert.equal(repos.task.delete.mock.callCount(), 0);
  });
});

describe("TaskController tasks about a person", () => {
  let repos: MockRepos;
  beforeEach(() => {
    repos = { task: { loadForAssociatedPerson: newMock(async (): Promise<Task[]> => [{ id: "t2", title: "Newer" }, { id: "t1", title: "Older" }]) } };
  });

  it("requires tasks view", async () => {
    const result = await makeController([], repos).getForAssociatedPerson("p2", req({}), res);
    assert.deepEqual(result, { obj: {}, status: 401 });
    assert.equal(repos.task.loadForAssociatedPerson.mock.callCount(), 0);
  });

  it("returns the church's tasks about that person", async () => {
    const result = await makeController(["tasksView"], repos).getForAssociatedPerson("p2", req({}), res);
    assertCalledWith(repos.task.loadForAssociatedPerson, "c1", "p2");
    assert.deepEqual(result, [{ id: "t2", title: "Newer" }, { id: "t1", title: "Older" }]);
  });
});

// #1708: GET /tasks also returns tasks assigned to the caller's groups.
describe("TaskController.getForPerson group tasks", () => {
  const withGroups = (groupIds: string[] | undefined, repos: MockRepos) => {
    const controller = new TaskController();
    controller.repos = Object.assign({} as Repos, repos);
    controller.actionWrapper = async (_req, _res, action) =>
      action({ churchId: "c1", personId: "p1", groupIds, checkAccess: () => false } as unknown as AuthenticatedUser);
    return controller;
  };
  let repos: MockRepos;
  beforeEach(() => { repos = { task: { loadForPerson: newMock(async (): Promise<Task[]> => []) } }; });

  it("passes the caller's group ids", async () => {
    await withGroups(["g1", "g2"], repos).getForPerson(req({}), res);
    assertCalledWith(repos.task.loadForPerson, "c1", "p1", "Open", ["g1", "g2"]);
  });

  it("passes no group ids when the caller has none", async () => {
    await withGroups(undefined, repos).getForPerson(req({}), res);
    assertCalledWith(repos.task.loadForPerson, "c1", "p1", "Open", []);
  });
});

describe("TaskController.getOpen", () => {
  const run = async (allowed: boolean) => {
    const loadOpen = newMock(async () => [{ id: "t1" }]);
    const controller = new TaskController();
    controller.repos = Object.assign({} as Repos, { task: { loadOpen } });
    controller.actionWrapper = async (_req, _res, action) => action({ churchId: "c1", personId: "p1", checkAccess: (p: IPermission) => allowed && String(p) === "tasksView" } as unknown as AuthenticatedUser);
    return { result: await controller.getOpen(req({}), res), loadOpen };
  };

  it("lists every open task for people with Tasks View", async () => {
    const { result, loadOpen } = await run(true);
    assert.deepEqual(result, [{ id: "t1" }]);
    assertCalledWith(loadOpen, "c1");
  });

  it("refuses everyone else", async () => {
    const { result, loadOpen } = await run(false);
    assert.equal((result as JsonOut).status, 401);
    assert.equal(loadOpen.mock.callCount(), 0);
  });
});
