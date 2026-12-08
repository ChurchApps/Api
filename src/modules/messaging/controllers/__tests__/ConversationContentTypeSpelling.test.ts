import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type { Request, Response } from "express";
import type { AuthenticatedUser } from "@churchapps/apihelper";
import type { Conversation, Message } from "../../models/index.js";

// conversations.contentType compares case-insensitively in MySQL, so a request for "Person" also loads the
// "person" note rows. Reads must be gated on each loaded row's stored type, not on the type the caller spelled.
mock.module("../../../../shared/infrastructure/index.js", { exports: { BaseController: class { constructor(_module?: string) {} async writeAuditLog() {} } } });
mock.module("../../repositories/index.js", { exports: { Repos: class {} } });
mock.module("@churchapps/apihelper", { exports: { ArrayHelper: { getOne: mock.fn() }, EncryptionHelper: { decrypt: mock.fn((s: string) => s) } } });
mock.module("../../helpers/DeliveryHelper.js", { exports: { DeliveryHelper: { sendConversationMessages: mock.fn() } } });
mock.module("../../helpers/NotificationHelper.js", { exports: { NotificationHelper: { checkShouldNotify: mock.fn() } } });
mock.module("../../../../shared/helpers/Permissions.js", { exports: { Permissions: { content: { edit: "contentEdit" }, tasks: { view: "tasksView" }, chat: { host: "chatHost" }, people: { edit: "peopleEdit", viewConfidentialNotes: "peopleViewConfidentialNotes" }, calendars: { admin: "calendarsAdmin" } } } });
const mockLoadEvent = mock.fn(async (): Promise<unknown> => ({ id: "evt1", approvalStatus: "pending", requestedBy: "requester" }));
mock.module("../../../../shared/modules/ContentModuleGateway.js", { exports: { getContentModuleGateway: () => ({ loadEvent: () => mockLoadEvent() }) } });

const { ConversationController } = await import("../ConversationController.js");

const noteConv: Conversation = { id: "note1", churchId: "c1", contentType: "person", contentId: "p1", allowAnonymousPosts: false, visibility: "hidden" };
const requestConv: Conversation = { id: "req1", churchId: "c1", contentType: "eventRequest", contentId: "evt1", allowAnonymousPosts: false, visibility: "hidden" };
const dmConv: Conversation = { id: "dm1", churchId: "c1", contentType: "privateMessage", contentId: "p1", allowAnonymousPosts: false, visibility: "hidden" };

const member = (access: string[] = []) => ({
  id: "u1",
  churchId: "c1",
  personId: "member",
  firstName: "Pat",
  lastName: "Doe",
  groupIds: [] as string[],
  leaderGroupIds: [] as string[],
  checkAccess: (perm: unknown) => access.some((a) => a === perm)
}) as AuthenticatedUser;

function controllerFor(principal: AuthenticatedUser, stored: Conversation[], pm: { fromPersonId: string; toPersonId: string } | null = null) {
  const repos = {
    conversation: { loadForContent: mock.fn(async () => stored), convertAllToModel: (rows: Conversation[]) => rows },
    message: { loadForConversationsPaginated: mock.fn(async (_c: string, ids: string[]) => new Map<string, Message[]>(ids.map((id) => [id, [{ id: "m-" + id, content: "secret" }]]))) },
    messageReaction: { loadForMessages: mock.fn(async (): Promise<unknown[]> => []) },
    privateMessage: { loadByConversationId: mock.fn(async () => pm), loadById: mock.fn(async () => pm) }
  };
  const controller = new ConversationController();
  controller.actionWrapper = (_req, _res, action) => action(principal);
  controller.actionWrapperAnon = (_req, _res, action) => action();
  controller.authUser = () => principal;
  Object.assign(controller, { repos, json: (obj: unknown, status: number) => ({ obj, status }) });
  return controller;
}

const res = {} as Response;
const req = { query: {} } as unknown as Request;
const returned = (result: unknown) => (Array.isArray(result) ? (result as Conversation[]).map((c) => c.id) : []);

describe("conversation reads by content and the spelling of contentType", () => {
  for (const [spelled, stored] of [["Person", noteConv], ["PERSON", noteConv], ["EventRequest", requestConv]] as const) {
    it(`returns no ${spelled} rows to a member who can't read them`, async () => {
      const result = await controllerFor(member(), [stored]).forContent(spelled, stored.contentId, req, res);
      assert.deepEqual(returned(result), []);
    });
  }

  it("returns no private message thread to someone who is not in it", async () => {
    const result = await controllerFor(member(), [dmConv], { fromPersonId: "a", toPersonId: "p1" }).forContent("privateMessage", "p1", req, res);
    assert.deepEqual(returned(result), []);
  });

  it("still returns the thread to a participant and notes to someone who may read them", async () => {
    assert.deepEqual(returned(await controllerFor(member(), [dmConv], { fromPersonId: "member", toPersonId: "p1" }).forContent("privateMessage", "p1", req, res)), ["dm1"]);
    assert.deepEqual(returned(await controllerFor(member(["peopleEdit"]), [noteConv]).forContent("person", "p1", req, res)), ["note1"]);
  });

  it("drops the same rows from the conversation lookup", async () => {
    const result = await controllerFor(member(), [noteConv]).loadByContent("c1", "Person", "p1", { } as Request<{}, {}, null>, res);
    assert.deepEqual(returned(result), []);
  });

  for (const spelled of ["EventRequest", "Person", "privatemessage"]) {
    it(`refuses to create a ${spelled} conversation`, async () => {
      const controller = controllerFor(member(), []);
      const save = mock.fn();
      Object.assign((controller as unknown as { repos: { conversation: Record<string, unknown> } }).repos.conversation, { save });
      const viaSave = await controller.save({ body: [{ contentType: spelled, contentId: "evt1", title: "x" }] } as Request<{}, {}, Conversation[]>, res);
      const viaStart = await controller.start({ body: { groupId: "", contentType: spelled, contentId: "evt1", title: "x", comment: "hi" } } as Request<{}, {}, { groupId: string; contentType: string; contentId: string; title: string; comment: string }>, res);
      const viaCurrent = await controller.current("c1", spelled, "evt1", {} as Request<{}, {}, {}>, res);
      for (const result of [viaSave, viaStart, viaCurrent]) assert.equal((result as { status?: number }).status, 400);
      assert.equal(save.mock.callCount(), 0);
    });
  }
});
