import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type { Request, Response } from "express";
import type { AuthenticatedUser } from "@churchapps/apihelper";
import type { Conversation, Message } from "../../models/index.js";
import { assertCalledWith, assertObjectContains, callArgs, objectContains } from "../../../../__tests__/assertHelpers.js";

// ChurchAppsSupport#1676: an event request has one thread that calendar staff and the requester share.
// The raw event row the content gateway hands back, as far as the gate reads it.
interface EventRow { id: string; approvalStatus?: string | null; requestedBy?: string | null; groupId?: string; notesViewRole?: string }

mock.module("../../../../shared/infrastructure/index.js", { exports: { BaseController: class { constructor(_module?: string) {} async writeAuditLog() {} } } });
mock.module("../../repositories/index.js", { exports: { Repos: class {} } });
mock.module("@churchapps/apihelper", { exports: { ArrayHelper: { getOne: mock.fn() }, EncryptionHelper: { decrypt: mock.fn((s: string) => s) } } });
mock.module("../../helpers/DeliveryHelper.js", { exports: { DeliveryHelper: { sendConversationMessages: mock.fn() } } });
mock.module("../../helpers/NotificationHelper.js", { exports: { NotificationHelper: { checkShouldNotify: mock.fn() } } });
mock.module("../../../../shared/helpers/Permissions.js", { exports: { Permissions: { content: { edit: "contentEdit" }, tasks: { view: "tasksView" }, chat: { host: "chatHost" }, people: { edit: "peopleEdit", viewConfidentialNotes: "peopleViewConfidentialNotes" }, calendars: { admin: "calendarsAdmin" } } } });
let mockLoadEvent = mock.fn(async (..._args: unknown[]): Promise<EventRow | null> => null);
mock.module("../../../../shared/modules/ContentModuleGateway.js", { exports: { getContentModuleGateway: () => ({ loadEvent: (...args: unknown[]) => mockLoadEvent(...args) }) } });

const { ConversationController } = await import("../ConversationController.js");
const { MessageController } = await import("../MessageController.js");
type ConversationController = InstanceType<typeof ConversationController>;
type MessageController = InstanceType<typeof MessageController>;

const thread: Conversation = { id: "conv1", churchId: "c1", contentType: "eventRequest", contentId: "evt1", allowAnonymousPosts: false, visibility: "hidden" };
const request: EventRow = { id: "evt1", approvalStatus: "pending", requestedBy: "requester" };

const au = (personId: string, access: string[] = [], groupIds: string[] = []) => ({
  id: "u-" + personId,
  churchId: "c1",
  personId,
  firstName: "Pat",
  lastName: "Doe",
  groupIds,
  leaderGroupIds: [] as string[],
  checkAccess: (perm: unknown) => access.some((a) => a === perm)
}) as AuthenticatedUser;

const REQUESTER = au("requester");
const OTHER_MEMBER = au("someoneElse", [], ["g1"]);
const CALENDAR_ADMIN = au("calAdmin", ["calendarsAdmin"]);
const CONTENT_EDITOR = au("editor", ["contentEdit"]);
const PEOPLE_EDITOR = au("peopleStaff", ["peopleEdit"]);

interface RepoOpts { byId?: Conversation | null; forContent?: Conversation[]; message?: Message | null; counts?: { id: string; contentId: string; postCount: number }[] }

function repos(opts: RepoOpts = {}) {
  return {
    conversation: {
      loadById: mock.fn(async () => (opts.byId === undefined ? thread : opts.byId)),
      loadForContent: mock.fn(async () => opts.forContent ?? []),
      loadCountsForContent: mock.fn(async (_churchId: string, _contentType: string, ids: string[]) => (opts.counts ?? []).filter((c) => ids.includes(c.contentId))),
      save: mock.fn(async (c: Conversation) => ({ ...c, id: c.id || "new1" })),
      updateStats: mock.fn(async (): Promise<void> => undefined),
      convertToModel: (c: Conversation) => c,
      convertAllToModel: (rows: Conversation[]) => rows
    },
    message: {
      loadForConversation: mock.fn(async (): Promise<Message[]> => [{ id: "m1" }]),
      loadById: mock.fn(async () => opts.message ?? {}),
      save: mock.fn(async (m: Message) => ({ ...m, id: m.id || "msg1" })),
      delete: mock.fn(async (): Promise<void> => undefined),
      convertToModel: (m: Message) => m,
      convertAllToModel: (rows: Message[]) => rows
    }
  };
}

interface JsonStub { obj?: unknown; status?: number }
const status = (result: unknown) => (result as JsonStub).status;
const res = {} as Response;
const req = (r: { body?: unknown; query?: Request["query"] } = {}) => r as Request;

function attach<C extends ConversationController | MessageController>(controller: C, r: ReturnType<typeof repos>, principal: AuthenticatedUser): C {
  controller.actionWrapper = (_req, _res, action) => action(principal);
  controller.actionWrapperAnon = (_req, _res, action) => action();
  controller.authUser = () => principal;
  Object.assign(controller, { repos: r, json: (obj: unknown, status: number): JsonStub => ({ obj, status }) });
  return controller;
}

beforeEach(() => {
  // mockReset + mockResolvedValue → a fresh mock.fn.
  mockLoadEvent = mock.fn(async (..._args: unknown[]): Promise<EventRow | null> => request);
});

describe("reading an event request thread", () => {
  const read = (principal: AuthenticatedUser) => attach(new MessageController(), repos(), principal).loadByConversation("conv1", req() as Request<{}, {}, []>, res);

  it("lets the requester and calendar staff read it", async () => {
    for (const principal of [REQUESTER, CALENDAR_ADMIN, CONTENT_EDITOR]) assert.deepEqual(await read(principal), [{ id: "m1" }]);
  });

  it("401s every other member, including staff without a calendar permission", async () => {
    for (const principal of [OTHER_MEMBER, PEOPLE_EDITOR]) assert.equal(status(await read(principal)), 401);
  });

  it("401s the former requester once the request is moved to someone else", async () => {
    mockLoadEvent.mock.mockImplementation(async () => ({ ...request, requestedBy: "newOwner" }));
    assert.equal(status(await read(REQUESTER)), 401);
  });

  it("401s a member on an event that was never a request", async () => {
    mockLoadEvent.mock.mockImplementation(async () => ({ id: "evt1", requestedBy: "requester", approvalStatus: null }));
    assert.equal(status(await read(REQUESTER)), 401);
  });

  it("gates the lookup by event the same way", async () => {
    const lookup = (principal: AuthenticatedUser) => attach(new ConversationController(), repos({ forContent: [thread] }), principal).loadByContent("c1", "eventRequest", "evt1", req() as Request<{}, {}, null>, res);
    assert.deepEqual(await lookup(REQUESTER), [thread]);
    assert.equal(status(await lookup(OTHER_MEMBER)), 401);
  });
});

describe("posting to an event request thread", () => {
  const post = (principal: AuthenticatedUser) => {
    const r = repos();
    return { r, result: attach(new MessageController(), r, principal).save(req({ body: [{ conversationId: "conv1", content: "Can we move it to 3pm?" }] }) as Request<{}, {}, Message[]>, res) };
  };

  it("saves a message from the requester and from calendar staff", async () => {
    for (const principal of [REQUESTER, CALENDAR_ADMIN, CONTENT_EDITOR]) {
      const { r, result } = post(principal);
      assert.equal(status(await result), undefined);
      assert.equal(r.message.save.mock.callCount(), 1);
    }
  });

  it("401s anyone else and saves nothing", async () => {
    const { r, result } = post(OTHER_MEMBER);
    assert.equal(status(await result), 401);
    assert.equal(r.message.save.mock.callCount(), 0);
  });
});

describe("removing a message from an event request thread", () => {
  const remove = (principal: AuthenticatedUser, authorId: string) => {
    const r = repos({ message: { id: "m1", conversationId: "conv1", personId: authorId } });
    return { r, result: attach(new MessageController(), r, principal).delete("m1", req() as Request<{}, {}, null>, res) };
  };

  it("lets the requester remove their own message but not a staff message", async () => {
    assert.equal(status(await remove(REQUESTER, "requester").result), 200);
    const blocked = remove(REQUESTER, "calAdmin");
    assert.equal(status(await blocked.result), 401);
    assert.equal(blocked.r.message.delete.mock.callCount(), 0);
  });

  it("lets calendar staff remove any message", async () => {
    assert.equal(status(await remove(CALENDAR_ADMIN, "requester").result), 200);
  });
});

describe("starting an event request thread", () => {
  const create = (principal: AuthenticatedUser, existing: Conversation[] = []) => {
    const r = repos({ forContent: existing });
    const body = [{ contentType: "eventRequest", contentId: "evt1", title: "Baptism", visibility: "public", allowAnonymousPosts: true, groupId: "g1" }];
    return { r, result: attach(new ConversationController(), r, principal).save(req({ body }) as Request<{}, {}, Conversation[]>, res) };
  };

  it("creates a hidden thread for the requester and for staff, whatever the client sent", async () => {
    for (const principal of [REQUESTER, CALENDAR_ADMIN]) {
      const { r, result } = create(principal);
      const saved = (await result) as Conversation[];
      assert.equal(saved.length, 1);
      assertObjectContains(saved[0], { id: "new1", churchId: "c1", contentType: "eventRequest", contentId: "evt1" });
      // objectContaining also requires the groupId key to be present.
      assert.ok(callArgs(r.conversation.save).some(a => a.length === 1 && objectContains(a[0], { visibility: "hidden", allowAnonymousPosts: false, groupId: undefined }) && "groupId" in (a[0] as object)));
    }
  });

  it("hands back the existing thread instead of making a second one", async () => {
    const { r, result } = create(CALENDAR_ADMIN, [thread]);
    assert.deepEqual(await result, [thread]);
    assert.equal(r.conversation.save.mock.callCount(), 0);
  });

  it("401s a member who did not make the request", async () => {
    const { r, result } = create(OTHER_MEMBER);
    assert.equal(status(await result), 401);
    assert.equal(r.conversation.save.mock.callCount(), 0);
  });
});

describe("event request message counts", () => {
  const counts = [{ id: "conv1", contentId: "evt1", postCount: 3 }, { id: "conv2", contentId: "evt2", postCount: 1 }];
  const call = (principal: AuthenticatedUser, eventIds = "evt1,evt2") => {
    const r = repos({ counts });
    return { r, result: attach(new ConversationController(), r, principal).eventRequestCounts(req({ query: { eventIds } }) as Request<{}, {}, null>, res) };
  };

  it("returns every asked-for request to calendar staff without loading events", async () => {
    assert.deepEqual(await call(CALENDAR_ADMIN).result, [{ eventId: "evt1", conversationId: "conv1", postCount: 3 }, { eventId: "evt2", conversationId: "conv2", postCount: 1 }]);
    assert.equal(mockLoadEvent.mock.callCount(), 0);
  });

  it("returns only the caller's own requests to a member", async () => {
    mockLoadEvent.mock.mockImplementation(async (_churchId, id) => (id === "evt1" ? request : { id: "evt2", approvalStatus: "pending", requestedBy: "someoneElse" }));
    const { r, result } = call(REQUESTER);
    assert.deepEqual(await result, [{ eventId: "evt1", conversationId: "conv1", postCount: 3 }]);
    assertCalledWith(r.conversation.loadCountsForContent, "c1", "eventRequest", ["evt1"]);
  });

  it("401s a signed-out caller", async () => {
    const anonymous = { id: "", churchId: "", checkAccess: () => false } as unknown as AuthenticatedUser;
    assert.equal(status(await call(anonymous).result), 401);
  });
});

describe("event notes stay staff-only", () => {
  it("still 401s the requester on the event's staff notes", async () => {
    const notes: Conversation = { ...thread, id: "notes1", contentType: "eventNote" };
    const r = repos({ byId: notes });
    assert.equal(status(await attach(new MessageController(), r, REQUESTER).loadByConversation("notes1", req() as Request<{}, {}, []>, res)), 401);
  });
});
