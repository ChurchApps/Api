import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type { Request, Response } from "express";
import type { AuthenticatedUser } from "@churchapps/apihelper";
import type { Connection, Conversation, Message, MessageReaction, PrivateMessage } from "../../models/index.js";
import { assertCalledWith, assertCalledWithMatching } from "../../../../__tests__/assertHelpers.js";

// The raw event and task rows the content and doing gateways hand back, as far as the notes gates read them.
interface EventRow { id: string; groupId?: string; notesViewRole?: string; notesPostRole?: string }
interface TaskRow { id: string; assignedToType?: string; assignedToId?: string; createdByType?: string; createdById?: string; associatedWithType?: string; associatedWithId?: string }

// Same scaffolding as PublicChatAccess.test.ts - the real canReadConversation runs.
mock.module("../../../../shared/infrastructure/index.js", { exports: { BaseController: class { constructor(_module?: string) {} async writeAuditLog() {} } } });
mock.module("../../repositories/index.js", { exports: { Repos: class {} } });
mock.module("@churchapps/apihelper", { exports: { ArrayHelper: { getOne: mock.fn() }, EncryptionHelper: { decrypt: mock.fn((s: string) => "decrypted:" + s) } } });
mock.module("../../helpers/DeliveryHelper.js", { exports: { DeliveryHelper: { sendConversationMessages: mock.fn(), sendAttendance: mock.fn(), sendBlockedIps: mock.fn() } } });
mock.module("../../helpers/NotificationHelper.js", { exports: { NotificationHelper: { checkShouldNotify: mock.fn() } } });
mock.module("../../../../shared/helpers/Permissions.js", { exports: { Permissions: { content: { edit: "contentEdit" }, tasks: { view: "tasksView" }, chat: { host: "chatHost" }, people: { edit: "peopleEdit", viewConfidentialNotes: "peopleViewConfidentialNotes" }, groups: { edit: "groupsEdit" }, groupMembers: { view: "groupMembersView" }, calendars: { admin: "calendarsAdmin" } } } });
const mockLoadEvent = mock.fn(async (..._args: unknown[]): Promise<EventRow | null> => null);
mock.module("../../../../shared/modules/ContentModuleGateway.js", { exports: { getContentModuleGateway: () => ({ loadEvent: (...args: unknown[]) => mockLoadEvent(...args), deleteChatFiles: async () => {} }) } });
mock.module("../../../../shared/modules/MembershipModuleGateway.js", { exports: { getMembershipModuleGateway: () => ({ loadChurch: mock.fn(async () => ({ id: "c1" })) }) } });

// workflowCard notes check the card through the doing gateway (lazy import in the controller).
const mockLoadTask = mock.fn(async (..._args: unknown[]): Promise<TaskRow | null> => null);
mock.module("../../../../shared/modules/DoingModuleGateway.js", { exports: { getDoingModuleGateway: () => ({ loadTask: (...args: unknown[]) => mockLoadTask(...args) }) } });

const { ConversationController } = await import("../ConversationController.js");
const { MessageController } = await import("../MessageController.js");
const { ConnectionController } = await import("../ConnectionController.js");
type ConversationController = InstanceType<typeof ConversationController>;
type MessageController = InstanceType<typeof MessageController>;
type ConnectionController = InstanceType<typeof ConnectionController>;

const groupConv = { id: "grp1", churchId: "c1", contentType: "group", contentId: "g1", allowAnonymousPosts: false, visibility: "public" };
const announceConv = { id: "ann1", churchId: "c1", contentType: "groupAnnouncement", contentId: "g1", allowAnonymousPosts: false, visibility: "public" };
const dmConv = { id: "dm1", churchId: "c1", contentType: "privateMessage", contentId: "pm1", allowAnonymousPosts: false, visibility: "hidden" };
const hostConv = { id: "host1", churchId: "c1", contentType: "streamingLiveHost", contentId: "svc1", allowAnonymousPosts: false, visibility: "public" };

interface PrincipalOpts { personId?: string; groupIds?: string[]; leaderGroupIds?: string[]; access?: string[] }

const au = (opts: PrincipalOpts = {}) => ({
  id: "u1",
  churchId: "c1",
  personId: opts.personId ?? "p1",
  groupIds: opts.groupIds ?? [],
  leaderGroupIds: opts.leaderGroupIds ?? [],
  // The mocked Permissions hand checkAccess plain strings.
  checkAccess: (perm: unknown) => (opts.access ?? []).some((a) => a === perm)
}) as AuthenticatedUser;

const MEMBER = au({ groupIds: ["g1"] });
const NON_MEMBER = au({ groupIds: ["other"] });
const LEADER = au({ leaderGroupIds: ["g1"] });
const STAFF = au({ access: ["contentEdit"] });
const HOST = au({ access: ["chatHost"] });

interface RepoOpts {
  byId?: Conversation;
  byIdOnly?: Conversation;
  byIds?: Conversation[];
  forContent?: Conversation[];
  current?: Conversation;
  posts?: Conversation[];
  messages?: Message[];
  privateMessage?: PrivateMessage;
  privateMessageByConversation?: PrivateMessage;
}

function repos(opts: RepoOpts = {}) {
  return {
    conversation: {
      loadById: mock.fn(async () => opts.byId ?? null),
      loadByIdOnly: mock.fn(async () => opts.byIdOnly ?? opts.byId ?? null),
      loadByIds: mock.fn(async () => opts.byIds ?? []),
      loadForContent: mock.fn(async () => opts.forContent ?? []),
      loadCurrent: mock.fn(async () => opts.current ?? null),
      loadPosts: mock.fn(async () => opts.posts ?? []),
      save: mock.fn(async (c: Conversation) => ({ ...c, id: c.id || "new1" })),
      updateStats: mock.fn(async (): Promise<void> => undefined),
      convertToModel: (c: Conversation) => c,
      convertAllToModel: (rows: Conversation[]) => rows
    },
    message: {
      loadForConversation: mock.fn(async () => opts.messages ?? [{ id: "m1" }]),
      loadForConversationsPaginated: mock.fn(async (_churchId: string, ids: string[]) => new Map(ids.map((id) => [id, opts.messages ?? [{ id: "m1" }]]))),
      loadByIds: mock.fn(async (): Promise<Message[]> => []),
      loadById: mock.fn(async (): Promise<Message | null> => null),
      save: mock.fn(async (m: Message) => ({ ...m, id: m.id || "msg1" })),
      convertToModel: (m: Message) => m,
      convertAllToModel: (rows: Message[]) => rows
    },
    messageReaction: { loadForMessages: mock.fn(async (): Promise<MessageReaction[]> => []) },
    connection: {
      loadForConversation: mock.fn(async (): Promise<Connection[]> => []),
      loadById: mock.fn(async (): Promise<Connection | null> => null),
      save: mock.fn(async (c: Connection) => ({ ...c, id: "cn1" })),
      delete: mock.fn(async (): Promise<void> => undefined),
      convertToModel: (c: Connection) => c,
      convertAllToModel: (rows: Connection[]) => rows
    },
    privateMessage: { loadById: mock.fn(async () => opts.privateMessage ?? null), loadByConversationId: mock.fn(async () => opts.privateMessageByConversation ?? null) }
  };
}

// What the stubbed json() hands back, and the shape the result assertions read.
interface JsonStub { obj?: unknown; status?: number }
const status = (result: unknown) => (result as JsonStub).status;

const res = {} as Response;
const req = (r: { body?: unknown; query?: Request["query"] } = {}) => r as Request;

function attach<C extends ConversationController | MessageController | ConnectionController>(controller: C, r: ReturnType<typeof repos>, principal: AuthenticatedUser): C {
  controller.actionWrapper = (_req, _res, action) => action(principal);
  controller.actionWrapperAnon = (_req, _res, action) => action();
  controller.authUser = () => principal;
  // repos is a partial mock and json() is swapped for a plain stub, so neither matches the real type.
  Object.assign(controller, { repos: r, json: (obj: unknown, status: number): JsonStub => ({ obj, status }) });
  return controller;
}

describe("ConversationController.forContent group membership", () => {
  const call = (principal: AuthenticatedUser, contentType = "group") => {
    const r = repos({ forContent: [contentType === "group" ? groupConv : announceConv] });
    const c = attach(new ConversationController(), r, principal);
    return { r, result: c.forContent(contentType, "g1", req({ query: {} }), res) };
  };

  it("401s a non-member and never loads the conversations", async () => {
    const { r, result } = call(NON_MEMBER);
    assert.equal(status(await result), 401);
    assert.equal(r.conversation.loadForContent.mock.callCount(), 0);
  });

  it("allows a member, a leader, and content.edit staff", async () => {
    for (const principal of [MEMBER, LEADER, STAFF]) {
      assert.deepEqual(await call(principal).result, [groupConv]);
    }
  });

  it("gates groupAnnouncement the same way", async () => {
    assert.equal(status(await call(NON_MEMBER, "groupAnnouncement").result), 401);
    assert.deepEqual(await call(MEMBER, "groupAnnouncement").result, [announceConv]);
  });

  it("401s a non-host asking for the host room and allows chat.host", async () => {
    const nonHost = repos({ forContent: [hostConv] });
    assert.equal(status(await attach(new ConversationController(), nonHost, MEMBER).forContent("streamingLiveHost", "svc1", req({ query: {} }), res)), 401);
    const host = repos({ forContent: [hostConv] });
    assert.deepEqual(await attach(new ConversationController(), host, HOST).forContent("streamingLiveHost", "svc1", req({ query: {} }), res), [hostConv]);
  });
});

describe("group and event notes", () => {
  const noteConv = { id: "gn1", churchId: "c1", contentType: "groupNote", contentId: "g1", allowAnonymousPosts: false, visibility: "hidden" };
  const eventConv = { id: "en1", churchId: "c1", contentType: "eventNote", contentId: "e1", allowAnonymousPosts: false, visibility: "hidden" };
  const forContent = (principal: AuthenticatedUser, conv: Conversation) =>
    attach(new ConversationController(), repos({ forContent: [conv] }), principal).forContent(conv.contentType, conv.contentId, req({ query: {} }), res);
  const post = (principal: AuthenticatedUser, conv: Conversation) =>
    attach(new MessageController(), repos({ byId: conv }), principal).save(req({ body: [{ conversationId: conv.id, content: "hi" }] }), res);

  it("hides group notes from members and every staff permission", async () => {
    for (const principal of [MEMBER, STAFF, au({ access: ["groupsEdit", "groupMembersView"] }), au({ leaderGroupIds: ["other"] })]) {
      assert.equal(status(await forContent(principal, noteConv)), 401);
      assert.equal(status(await post(principal, noteConv)), 401);
    }
  });

  it("lets the group's leaders read and post group notes", async () => {
    assert.deepEqual(await forContent(LEADER, noteConv), [noteConv]);
    assert.notEqual(status(await post(LEADER, noteConv)), 401);
  });

  it("gates event notes by the event's view and post roles", async () => {
    mockLoadEvent.mock.mockImplementation(async () => ({ id: "e1", groupId: "g1", notesViewRole: "members", notesPostRole: "leaders" }));
    assert.deepEqual(await forContent(MEMBER, eventConv), [eventConv]);
    assert.equal(status(await forContent(NON_MEMBER, eventConv)), 401);
    assert.equal(status(await post(MEMBER, eventConv)), 401);
    assert.notEqual(status(await post(LEADER, eventConv)), 401);
    assert.deepEqual(await forContent(STAFF, eventConv), [eventConv]);
  });

  it("defaults event notes to staff only", async () => {
    mockLoadEvent.mock.mockImplementation(async () => ({ id: "e1", groupId: "g1" }));
    assert.equal(status(await forContent(LEADER, eventConv)), 401);
    assert.deepEqual(await forContent(au({ access: ["calendarsAdmin"] }), eventConv), [eventConv]);
  });
});

describe("ConversationController.loadByContent / current on the host room", () => {
  it("401s loadByContent for a non-host and returns rows for a host", async () => {
    const nonHost = repos({ forContent: [hostConv] });
    assert.equal(status(await attach(new ConversationController(), nonHost, MEMBER).loadByContent("c1", "streamingLiveHost", "svc1", req(), res)), 401);
    const host = repos({ forContent: [hostConv] });
    assert.deepEqual(await attach(new ConversationController(), host, HOST).loadByContent("c1", "streamingLiveHost", "svc1", req(), res), [hostConv]);
  });

  it("401s current for a non-host and returns the room for a host", async () => {
    const nonHost = repos({ current: hostConv });
    assert.equal(status(await attach(new ConversationController(), nonHost, MEMBER).current("c1", "streamingLiveHost", "svc1", req(), res)), 401);
    assert.equal(nonHost.conversation.loadCurrent.mock.callCount(), 0);
    const host = repos({ current: hostConv });
    assert.deepEqual(await attach(new ConversationController(), host, HOST).current("c1", "streamingLiveHost", "svc1", req(), res), hostConv);
  });

  it("401s current for a group the caller does not belong to", async () => {
    const r = repos({ current: groupConv });
    assert.equal(status(await attach(new ConversationController(), r, NON_MEMBER).current("c1", "group", "g1", req(), res)), 401);
    const ok = repos({ current: groupConv });
    assert.deepEqual(await attach(new ConversationController(), ok, MEMBER).current("c1", "group", "g1", req(), res), groupConv);
  });
});

describe("ConversationController.getTimelineByIds", () => {
  const call = (principal: AuthenticatedUser) => {
    const r = repos({ byIds: [groupConv, dmConv] });
    return attach(new ConversationController(), r, principal).getTimelineByIds(req({ query: { ids: "grp1,dm1" } }), res);
  };

  it("drops conversations the caller cannot read", async () => {
    assert.deepEqual(await call(NON_MEMBER), []);
  });

  it("keeps the group for a member or staff, and a DM only for the people in it", async () => {
    assert.deepEqual(await call(MEMBER), [groupConv]);
    assert.deepEqual(await call(STAFF), [groupConv]);
  });
});

describe("MessageController read paths", () => {
  const loadByConversation = (principal: AuthenticatedUser, opts: RepoOpts) => {
    const r = repos(opts);
    const c = attach(new MessageController(), r, principal);
    return { r, result: c.loadByConversation(opts.byId.id, req(), res) };
  };

  it("401s a non-member reading a group conversation and allows a member", async () => {
    const denied = loadByConversation(NON_MEMBER, { byId: groupConv });
    assert.equal(status(await denied.result), 401);
    assert.equal(denied.r.message.loadForConversation.mock.callCount(), 0);
    assert.deepEqual(await loadByConversation(MEMBER, { byId: groupConv }).result, [{ id: "m1" }]);
  });

  it("401s a DM for a non-participant and allows a participant", async () => {
    const denied = loadByConversation(NON_MEMBER, { byId: dmConv, privateMessage: { fromPersonId: "pX", toPersonId: "pY" } });
    assert.equal(status(await denied.result), 401);
    assert.deepEqual(await loadByConversation(NON_MEMBER, { byId: dmConv, privateMessage: { fromPersonId: "p1", toPersonId: "pY" } }).result, [{ id: "m1" }]);
  });

  it("401s content.edit staff on a DM they are not part of", async () => {
    const denied = loadByConversation(STAFF, { byId: dmConv, privateMessage: { fromPersonId: "pX", toPersonId: "pY" } });
    assert.equal(status(await denied.result), 401);
    assert.equal(denied.r.message.loadForConversation.mock.callCount(), 0);
    assert.deepEqual(await loadByConversation(STAFF, { byId: dmConv, privateMessage: { fromPersonId: "p1", toPersonId: "pY" } }).result, [{ id: "m1" }]);
  });

  it("lets a participant read a DM whose contentId is a person id", async () => {
    const personKeyed = { ...dmConv, contentId: "pY" };
    assert.deepEqual(await loadByConversation(NON_MEMBER, { byId: personKeyed, privateMessageByConversation: { fromPersonId: "pY", toPersonId: "p1" } }).result, [{ id: "m1" }]);
    assert.equal(status(await loadByConversation(NON_MEMBER, { byId: personKeyed, privateMessageByConversation: { fromPersonId: "pY", toPersonId: "pZ" } }).result), 401);
  });

  it("401s catchup on the host room for a non-host and allows a host", async () => {
    const denied = repos({ byId: hostConv });
    assert.equal(status(await attach(new MessageController(), denied, MEMBER).catchup("c1", "host1", req(), res)), 401);
    const allowed = repos({ byId: hostConv });
    assert.deepEqual(await attach(new MessageController(), allowed, HOST).catchup("c1", "host1", req(), res), [{ id: "m1" }]);
  });
});

describe("ConnectionController.save on the host room", () => {
  it("401s a non-host and lets a host join", async () => {
    const denied = repos({ byIdOnly: hostConv });
    assert.equal(status(await attach(new ConnectionController(), denied, MEMBER).save(req({ body: [{ conversationId: "host1", socketId: "s1" }] }), res)), 401);
    assert.equal(denied.connection.save.mock.callCount(), 0);
    const allowed = repos({ byIdOnly: hostConv });
    await attach(new ConnectionController(), allowed, HOST).save(req({ body: [{ conversationId: "host1", socketId: "s1" }] }), res);
    assertCalledWithMatching(allowed.connection.save, { churchId: "c1", conversationId: "host1" });
  });

  it("401s a non-member joining a group room", async () => {
    const r = repos({ byIdOnly: groupConv });
    assert.equal(status(await attach(new ConnectionController(), r, NON_MEMBER).save(req({ body: [{ conversationId: "grp1", socketId: "s1" }] }), res)), 401);
    assert.equal(r.connection.save.mock.callCount(), 0);
  });
});

describe("cross-church and ownership gates", () => {
  const otherChurchNote = { id: "note1", churchId: "c2", contentType: "person", contentId: "pv1", allowAnonymousPosts: false, visibility: "hidden" };
  const NOTES_STAFF = au({ access: ["peopleEdit"] });

  it("401s another church's person-note conversation even with people.edit", async () => {
    const r = repos({ byId: otherChurchNote });
    assert.equal(status(await attach(new ConversationController(), r, NOTES_STAFF).loadById("c2", "note1", req(), res)), 401);
  });

  it("401s listing another church's person notes by content", async () => {
    const r = repos({ forContent: [otherChurchNote] });
    assert.equal(status(await attach(new ConversationController(), r, NOTES_STAFF).loadByContent("c2", "person", "pv1", req(), res)), 401);
  });

  it("401s /posts/group for a non-member", async () => {
    const r = repos();
    assert.equal(status(await attach(new ConversationController(), r, NON_MEMBER).getPostsForGroup("g1", req(), res)), 401);
    assert.equal(r.conversation.loadPosts.mock.callCount(), 0);
  });

  describe("posts feeds hide leader-only notes", () => {
    const postRows = () => [
      { id: "grp1", contentType: "group", contentId: "g1", groupId: "g1" },
      { id: "gn1", contentType: "groupNote", contentId: "g1", groupId: "g1" }
    ];
    const ids = (rows: unknown) => (rows as Conversation[]).map((c) => c.id);

    it("drops group notes from /posts for a member who is not a leader", async () => {
      const r = repos({ posts: postRows() });
      assert.deepEqual(ids(await attach(new ConversationController(), r, MEMBER).getPosts(req(), res)), ["grp1"]);
    });

    it("drops group notes from /posts/group for content.edit staff", async () => {
      const r = repos({ posts: postRows() });
      assert.deepEqual(ids(await attach(new ConversationController(), r, STAFF).getPostsForGroup("g1", req(), res)), ["grp1"]);
    });

    it("keeps group notes for the group's leader", async () => {
      const r = repos({ posts: postRows() });
      const leader = au({ groupIds: ["g1"], leaderGroupIds: ["g1"] });
      assert.deepEqual(ids(await attach(new ConversationController(), r, leader).getPosts(req(), res)), ["grp1", "gn1"]);
    });
  });

  it("401s a member rewriting an existing DM conversation", async () => {
    const r = repos({ byId: dmConv });
    const result = await attach(new ConversationController(), r, MEMBER).save(req({ body: [{ id: "dm1", contentType: "group", contentId: "g1", groupId: "g1" }] }), res);
    assert.equal(status(result), 401);
    assert.equal(r.conversation.save.mock.callCount(), 0);
  });

  it("401s a content editor moving a private thread into a group", async () => {
    const r = repos({ byId: dmConv });
    const result = await attach(new ConversationController(), r, STAFF).save(req({ body: [{ id: "dm1", groupId: "g1" }] }), res);
    assert.equal(status(result), 401);
    assert.equal(r.conversation.save.mock.callCount(), 0);
  });

  it("401s a content editor deleting a private thread, but not a group one", async () => {
    const remove = async (conv: Conversation) => {
      const del = mock.fn(async (): Promise<void> => undefined);
      const r = repos({ byId: conv });
      Object.assign(r.conversation, { delete: del });
      const result = await attach(new ConversationController(), r, STAFF).delete("c1", conv.id, req(), res);
      return { status: status(result), deleted: del.mock.callCount() };
    };
    assert.deepEqual(await remove(dmConv), { status: 401, deleted: 0 });
    assert.equal((await remove(groupConv)).deleted, 1);
  });

  it("never shows a private thread in a group feed", async () => {
    const r = repos({ posts: [groupConv, { ...dmConv, groupId: "g1" }] });
    const result = await attach(new ConversationController(), r, MEMBER).getPosts(req(), res) as Conversation[];
    assert.deepEqual(result.map((c) => c.id), ["grp1"]);
  });

  it("forces the connection personId to the caller", async () => {
    const r = repos({ byIdOnly: groupConv });
    await attach(new ConnectionController(), r, MEMBER).save(req({ body: [{ conversationId: "grp1", socketId: "s1", personId: "pVictim" }] }), res);
    assertCalledWithMatching(r.connection.save, { personId: "p1" });
  });
});

// forContent used to await one messages query per conversation in turn; a busy group feed paid that N times.
describe("ConversationController.forContent message loading", () => {
  const convs = [
    { id: "cv1", churchId: "c1", contentType: "group", contentId: "g1" },
    { id: "cv2", churchId: "c1", contentType: "group", contentId: "g1" },
    { id: "cv3", churchId: "c1", contentType: "group", contentId: "g1" }
  ];
  const pages: Record<string, Message[]> = {
    cv1: [{ id: "m12", conversationId: "cv1" }, { id: "m11", conversationId: "cv1" }],
    cv3: [{ id: "m31", conversationId: "cv3" }]
  };
  const setup = () => {
    const r = repos({ forContent: convs.map((c) => ({ ...c })) });
    r.message.loadForConversationsPaginated = mock.fn(async (_churchId: string, ids: string[]) => new Map(ids.filter((id) => pages[id]).map((id) => [id, pages[id]])));
    r.messageReaction.loadForMessages = mock.fn(async () => [{ messageId: "m11", emoji: "👍", personId: "p1" }]);
    const c = attach(new ConversationController(), r, MEMBER);
    return { r, run: () => c.forContent("group", "g1", req({ query: { page: "2", limit: "5" } }), res) };
  };

  it("loads every conversation's page in one repo call with the caller's church, page and limit", async () => {
    const { r, run } = setup();
    await run();
    assert.equal(r.message.loadForConversationsPaginated.mock.callCount(), 1);
    assertCalledWith(r.message.loadForConversationsPaginated, "c1", ["cv1", "cv2", "cv3"], 2, 5);
  });

  it("returns the same shape as before: conversations in order, their messages, empty ones dropped, reactions attached", async () => {
    const { run } = setup();
    assert.deepEqual(await run(), [
      {
        ...convs[0],
        messages: [
          { id: "m12", conversationId: "cv1", reactions: [] },
          { id: "m11", conversationId: "cv1", reactions: [{ emoji: "👍", count: 1, mine: true }] }
        ]
      },
      { ...convs[2], messages: [{ id: "m31", conversationId: "cv3", reactions: [] }] }
    ]);
  });
});

describe("workflowCard notes are readable only by people who can open the card", () => {
  const cardConv = { id: "card1", churchId: "c1", contentType: "workflowCard", contentId: "t1", allowAnonymousPosts: false, visibility: "hidden" };
  const ASSIGNEE = au({ personId: "p9" });
  const TASK_VIEWER = au({ access: ["tasksView"] });
  beforeEach(() => mockLoadTask.mock.mockImplementation(async () => ({ id: "t1", assignedToType: "person", assignedToId: "p9" })));

  const readers: [string, (principal: AuthenticatedUser) => Promise<unknown>][] = [
    ["messages/conversation/:id", (p) => attach(new MessageController(), repos({ byId: cardConv }), p).loadByConversation("card1", req(), res)],
    ["messages/catchup/:churchId/:id", (p) => attach(new MessageController(), repos({ byId: cardConv }), p).catchup("c1", "card1", req(), res)],
    ["conversations/messages/workflowCard/:taskId", (p) => attach(new ConversationController(), repos({ forContent: [cardConv] }), p).forContent("workflowCard", "t1", req({ query: {} }), res)],
    ["conversations/:churchId/workflowCard/:taskId", (p) => attach(new ConversationController(), repos({ forContent: [cardConv] }), p).loadByContent("c1", "workflowCard", "t1", req(), res)],
    ["conversations/current/:churchId/workflowCard/:taskId", (p) => attach(new ConversationController(), repos({ current: cardConv }), p).current("c1", "workflowCard", "t1", req(), res)]
  ];

  for (const [name, read] of readers) {
    it(`${name} refuses a church member with no tie to the card`, async () => {
      assert.equal(status(await read(MEMBER)), 401);
    });
  }

  for (const [name, read] of readers) {
    it(`${name} still serves the assignee and tasks.view staff`, async () => {
      for (const principal of [ASSIGNEE, TASK_VIEWER]) {
        const result = await read(principal);
        assert.notEqual((result as JsonStub | undefined)?.status, 401);
      }
    });
  }
});

describe("plain task notes are readable only by people who can open the task", () => {
  const taskConv = { id: "task1", churchId: "c1", contentType: "task", contentId: "t2", allowAnonymousPosts: false, visibility: "hidden" };
  const SUBMITTER = au({ personId: "p8" });
  const TASK_VIEWER = au({ access: ["tasksView"] });
  beforeEach(() => mockLoadTask.mock.mockImplementation(async () => ({ id: "t2", createdByType: "person", createdById: "p8", associatedWithType: "person", associatedWithId: "p8" })));

  const readers: [string, (principal: AuthenticatedUser) => Promise<unknown>][] = [
    ["messages/conversation/:id", (p) => attach(new MessageController(), repos({ byId: taskConv }), p).loadByConversation("task1", req(), res)],
    ["messages/catchup/:churchId/:id", (p) => attach(new MessageController(), repos({ byId: taskConv }), p).catchup("c1", "task1", req(), res)],
    ["conversations/messages/task/:taskId", (p) => attach(new ConversationController(), repos({ forContent: [taskConv] }), p).forContent("task", "t2", req({ query: {} }), res)],
    ["conversations/:churchId/task/:taskId", (p) => attach(new ConversationController(), repos({ forContent: [taskConv] }), p).loadByContent("c1", "task", "t2", req(), res)],
    ["conversations/current/:churchId/task/:taskId", (p) => attach(new ConversationController(), repos({ current: taskConv }), p).current("c1", "task", "t2", req(), res)]
  ];

  for (const [name, read] of readers) {
    it(`${name} refuses a church member with no tie to the task`, async () => {
      assert.equal(status(await read(MEMBER)), 401);
    });
  }

  for (const [name, read] of readers) {
    it(`${name} still serves the submitter and tasks.view staff`, async () => {
      for (const principal of [SUBMITTER, TASK_VIEWER]) {
        const result = await read(principal);
        assert.notEqual((result as JsonStub | undefined)?.status, 401);
      }
    });
  }
});
