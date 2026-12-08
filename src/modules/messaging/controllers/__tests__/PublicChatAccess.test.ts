import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type { Request, Response } from "express";
import type { AuthenticatedUser } from "@churchapps/apihelper";
import type { Connection, Conversation, Message, PrivateMessage } from "../../models/index.js";
import { assertCalledWith, assertCalledWithMatching, assertObjectContains } from "../../../../__tests__/assertHelpers.js";

const decrypt = mock.fn((s: string) => `decrypted:${s}`);

// Only the infrastructure is stubbed — MessagingBaseController itself is the real one, so these tests
// exercise the actual isAnonPublicConversation / isAuthenticated / isSameChurch gates.
mock.module("../../../../shared/infrastructure/index.js", { exports: { BaseController: class { constructor(_module?: string) {} } } });
mock.module("../../repositories/index.js", { exports: { Repos: class {} } });
mock.module("@churchapps/apihelper", { exports: { ArrayHelper: { getOne: mock.fn() }, EncryptionHelper: { decrypt } } });
const deliveryHelper = { sendConversationMessages: mock.fn(), sendAttendance: mock.fn(), sendBlockedIps: mock.fn() };
mock.module("../../helpers/DeliveryHelper.js", { exports: { DeliveryHelper: deliveryHelper } });
mock.module("../../helpers/NotificationHelper.js", { exports: { NotificationHelper: { checkShouldNotify: mock.fn() } } });
mock.module("../../../../shared/helpers/Permissions.js", { exports: { Permissions: { content: { edit: "contentEdit" }, chat: { host: "chatHost" }, people: { edit: "peopleEdit", viewConfidentialNotes: "peopleViewConfidentialNotes" } } } });
const loadChurch = mock.fn(async (id: string) => (id === "c1" ? { id } : null));
mock.module("../../../../shared/modules/MembershipModuleGateway.js", { exports: { getMembershipModuleGateway: () => ({ loadChurch }) } });

const { ConversationController } = await import("../ConversationController.js");
const { MessageController } = await import("../MessageController.js");
const { ConnectionController } = await import("../ConnectionController.js");
type ConversationController = InstanceType<typeof ConversationController>;
type MessageController = InstanceType<typeof MessageController>;
type ConnectionController = InstanceType<typeof ConnectionController>;

const publicLive = { id: "live1", churchId: "c1", contentType: "streamingLive", contentId: "svc1", allowAnonymousPosts: true, visibility: "public" };
const groupConv = { id: "grp1", churchId: "c1", contentType: "group", contentId: "g1", allowAnonymousPosts: true, visibility: "public" };
const dmConv = { id: "dm1", churchId: "c1", contentType: "privateMessage", contentId: "pm1", allowAnonymousPosts: false, visibility: "hidden" };
const hostConv = { id: "host1", churchId: "c1", contentType: "streamingLiveHost", contentId: "svc1", allowAnonymousPosts: true, visibility: "public" };
const legacyFlag = { id: "leg1", churchId: "c1", contentType: "group", contentId: "g1", allowAnonymousPosts: true, visibility: "public" };

// What CustomBaseController.authUser() hands back with no Authorization header: an AuthenticatedUser
// built from an empty Principal, i.e. blank strings rather than null.
const ANON_AU = { id: "", churchId: "", personId: "", checkAccess: (_perm: unknown): boolean => false } as AuthenticatedUser;
const memberAu = (churchId = "c1") => ({ id: "u1", churchId, personId: "p1", checkAccess: (_perm: unknown): boolean => false }) as AuthenticatedUser;
// The mocked Permissions hand checkAccess plain strings.
const hostAu = (churchId = "c1") => ({ id: "u2", churchId, personId: "p2", checkAccess: (p: unknown): boolean => p === "chatHost" }) as AuthenticatedUser;

// What the stubbed json() hands back, and the shape the result assertions read.
interface JsonStub { obj?: unknown; status?: number }
const status = (result: unknown) => (result as JsonStub).status;

const res = {} as Response;
const req = (r: { body?: unknown } = {}) => r as Request;

function attach<C extends ConversationController | MessageController | ConnectionController>(controller: C, repos: ReturnType<typeof conversationRepos>, opts: { au?: AuthenticatedUser } = {}): C {
  const au = opts.au ?? ANON_AU;
  // Production actionWrapper does NOT reject anonymous callers — it runs the action with the empty
  // AuthenticatedUser above. Modelling that is the whole point: handlers must check the JWT themselves.
  controller.actionWrapper = (_req, _res, action) => action(au);
  controller.actionWrapperAnon = (_req, _res, action) => action();
  controller.authUser = () => au;
  // repos is a partial mock and json() is swapped for a plain stub, so neither matches the real type.
  Object.assign(controller, { repos, json: (obj: unknown, status: number): JsonStub => ({ obj, status }) });
  return controller;
}

interface RepoOpts {
  current?: Conversation;
  byId?: Conversation;
  byIdOnly?: Conversation;
  forContent?: Conversation[];
  privateMessage?: PrivateMessage;
  messages?: Message[];
  message?: Message;
  connections?: Connection[];
  socketConnections?: Connection[];
  existingConnection?: Connection;
}

function conversationRepos(opts: RepoOpts = {}) {
  return {
    conversation: {
      loadCurrent: mock.fn(async () => opts.current ?? null),
      loadById: mock.fn(async (_churchId: string, _id: string): Promise<Conversation | null> => opts.byId ?? null),
      loadByIdOnly: mock.fn(async (_id: string): Promise<Conversation | null> => opts.byIdOnly ?? opts.byId ?? null),
      loadForContent: mock.fn(async () => opts.forContent ?? []),
      save: mock.fn(async (c: Conversation) => ({ ...c, id: c.id || "new1" })),
      updateStats: mock.fn(async (): Promise<void> => undefined),
      convertToModel: (c: Conversation) => c,
      convertAllToModel: (rows: Conversation[]) => rows
    },
    privateMessage: { loadById: mock.fn(async () => opts.privateMessage ?? null) }
  };
}

function messageRepos(opts: RepoOpts = {}) {
  return {
    ...conversationRepos(opts),
    message: {
      loadForConversation: mock.fn(async () => opts.messages ?? [{ id: "m1", conversationId: opts.byId?.id }]),
      loadById: mock.fn(async () => opts.message ?? { id: "m1", conversationId: opts.byId?.id }),
      save: mock.fn(async (m: Message) => ({ ...m, id: m.id || "mNew" })),
      convertToModel: (m: Message) => m,
      convertAllToModel: (rows: Message[]) => rows
    }
  };
}

function connectionRepos(opts: RepoOpts = {}) {
  let created = 0;
  return {
    ...conversationRepos(opts),
    connection: {
      loadForConversation: mock.fn(async () => opts.connections ?? [{ id: "cn1", displayName: "Anonymous_1" }]),
      loadBySocketId: mock.fn(async () => opts.socketConnections ?? []),
      loadById: mock.fn(async () => opts.existingConnection ?? null),
      save: mock.fn(async (c: Connection) => ({ ...c, id: c.id || `cnNew${++created}` })),
      delete: mock.fn(async (): Promise<void> => undefined),
      deleteForRoom: mock.fn(async (): Promise<void> => undefined),
      convertToModel: (c: Connection) => c,
      convertAllToModel: (rows: Connection[]) => rows
    }
  };
}

beforeEach(() => {
  decrypt.mock.resetCalls();
  // mockReset → a fresh mock.fn on the mocked DeliveryHelper.
  deliveryHelper.sendAttendance = mock.fn();
  deliveryHelper.sendBlockedIps = mock.fn();
  deliveryHelper.sendConversationMessages = mock.fn();
});

describe("ConversationController.current", () => {
  it("returns an existing public streamingLive room and does not create", async () => {
    const repos = conversationRepos({ current: publicLive });
    const controller = attach(new ConversationController(), repos);
    const result = await controller.current("c1", "streamingLive", "svc1", req(), res);
    assertObjectContains(result, { id: "live1", contentType: "streamingLive" });
    assert.equal(repos.conversation.save.mock.callCount(), 0);
    assert.equal(decrypt.mock.callCount(), 0);
  });

  it("lazily creates the public streamingLive room for anon when the church is real", async () => {
    const repos = conversationRepos({ current: null });
    const controller = attach(new ConversationController(), repos);
    const result = await controller.current("c1", "streamingLive", "svc1", req(), res);
    assert.ok(repos.conversation.save.mock.callCount() > 0);
    assertObjectContains(result, { contentType: "streamingLive", visibility: "public", allowAnonymousPosts: true });
  });

  it("404s for anon when the streamingLive room is missing and the church does not exist", async () => {
    const repos = conversationRepos({ current: null });
    const controller = attach(new ConversationController(), repos);
    const result = await controller.current("ghost", "streamingLive", "svc1", req(), res);
    assert.equal(status(result), 404);
    assert.equal(repos.conversation.save.mock.callCount(), 0);
  });

  it("rejects anon /current for group, person, and privateMessage", async () => {
    for (const contentType of ["group", "person", "privateMessage"]) {
      const repos = conversationRepos();
      const controller = attach(new ConversationController(), repos);
      const result = await controller.current("c1", contentType, "x1", req(), res);
      assert.equal(status(result), 401);
      assert.equal(repos.conversation.save.mock.callCount(), 0);
      assert.equal(decrypt.mock.callCount(), 0);
    }
  });

  it("does not decrypt or create streamingLiveHost for anon", async () => {
    const repos = conversationRepos();
    const controller = attach(new ConversationController(), repos);
    const result = await controller.current("c1", "streamingLiveHost", "encrypted-room-id-longer-than-eleven", req(), res);
    assert.equal(status(result), 401);
    assert.equal(decrypt.mock.callCount(), 0);
    assert.equal(repos.conversation.save.mock.callCount(), 0);
  });

  it("401s an authenticated caller asking for another church's rooms", async () => {
    const repos = conversationRepos();
    const controller = attach(new ConversationController(), repos, { au: memberAu("c2") });
    const result = await controller.current("c1", "group", "g1", req(), res);
    assert.equal(status(result), 401);
    assert.equal(repos.conversation.save.mock.callCount(), 0);
  });

  it("creates a public livestream room for a same-church authenticated caller", async () => {
    const repos = conversationRepos({ current: null });
    const controller = attach(new ConversationController(), repos, { au: memberAu() });
    const result = await controller.current("c1", "streamingLive", "svc1", req(), res);
    assertCalledWithMatching(repos.conversation.save, { contentType: "streamingLive", visibility: "public", allowAnonymousPosts: true, contentId: "svc1" });
    assert.equal((result as Conversation).allowAnonymousPosts, true);
    assert.equal(decrypt.mock.callCount(), 0);
  });

  it("does not flip flags on an existing livestream row", async () => {
    const existing = { ...publicLive, allowAnonymousPosts: false, visibility: "hidden" };
    const repos = conversationRepos({ current: existing });
    const controller = attach(new ConversationController(), repos, { au: memberAu() });
    const result = await controller.current("c1", "streamingLive", "svc1", req(), res);
    assert.deepEqual(result, existing);
    assert.equal(repos.conversation.save.mock.callCount(), 0);
  });

  it("ensures a public livestream room when an authenticated host opens host chat", async () => {
    const repos = conversationRepos({ current: null });
    const controller = attach(new ConversationController(), repos, { au: hostAu() });
    await controller.current("c1", "streamingLiveHost", "encrypted-room-id-longer-than-eleven", req(), res);
    assertCalledWith(decrypt, "encrypted-room-id-longer-than-eleven");
    assertCalledWithMatching(repos.conversation.save, { contentType: "streamingLiveHost", allowAnonymousPosts: false, contentId: "decrypted:encrypted-room-id-longer-than-eleven" });
    assertCalledWithMatching(repos.conversation.save, { contentType: "streamingLive", allowAnonymousPosts: true, visibility: "public", contentId: "decrypted:encrypted-room-id-longer-than-eleven" });
  });
});

describe("ConversationController.loadByContent / loadById", () => {
  it("returns public livestream conversations", async () => {
    const repos = conversationRepos({ forContent: [publicLive], byId: publicLive });
    const controller = attach(new ConversationController(), repos);
    const list = await controller.loadByContent("c1", "streamingLive", "svc1", req(), res);
    assert.deepEqual(list, [publicLive]);
    const one = await controller.loadById("c1", "live1", req(), res);
    assert.deepEqual(one, publicLive);
  });

  it("401s group and person conversations", async () => {
    const repos = conversationRepos({ forContent: [groupConv], byId: groupConv });
    const controller = attach(new ConversationController(), repos);
    assert.equal(status(await controller.loadByContent("c1", "group", "g1", req(), res)), 401);
    assert.equal(status(await controller.loadById("c1", "grp1", req(), res)), 401);
  });
});

describe("ConversationController.ensure", () => {
  it("creates a public streamingLive room for the JWT church", async () => {
    const repos = conversationRepos({ current: null });
    const controller = attach(new ConversationController(), repos, { au: memberAu() });
    await controller.ensure(req({ body: { contentType: "streamingLive", contentId: "svc1" } }), res);
    assertCalledWithMatching(repos.conversation.save, { churchId: "c1", contentType: "streamingLive", allowAnonymousPosts: true, visibility: "public" });
  });

  // actionWrapper runs the action for anonymous callers too, so without the explicit JWT check this
  // used to create a streamingLive room under churchId "".
  it("401s an anonymous caller instead of creating a room", async () => {
    const repos = conversationRepos({ current: null });
    const controller = attach(new ConversationController(), repos);
    const result = await controller.ensure(req({ body: { contentType: "streamingLive", contentId: "svc1" } }), res);
    assert.equal(status(result), 401);
    assert.equal(repos.conversation.save.mock.callCount(), 0);
    assert.equal(repos.conversation.loadCurrent.mock.callCount(), 0);
  });

  it("401s a token that carries no church", async () => {
    const repos = conversationRepos({ current: null });
    const controller = attach(new ConversationController(), repos, { au: { id: "u1", churchId: "", checkAccess: (_perm: unknown): boolean => false } as AuthenticatedUser });
    const result = await controller.ensure(req({ body: { contentType: "streamingLive", contentId: "svc1" } }), res);
    assert.equal(status(result), 401);
    assert.equal(repos.conversation.save.mock.callCount(), 0);
  });

  it("rejects ensure for non-livestream types and for a missing contentId", async () => {
    const repos = conversationRepos();
    const controller = attach(new ConversationController(), repos, { au: memberAu() });
    assert.equal(status(await controller.ensure(req({ body: { contentType: "group", contentId: "g1" } }), res)), 401);
    assert.equal(status(await controller.ensure(req({ body: { contentType: "streamingLive" } }), res)), 401);
    assert.equal(repos.conversation.save.mock.callCount(), 0);
  });
});

describe("MessageController.catchup / loadById / send", () => {
  it("allows catchup and send on a public streamingLive room", async () => {
    const repos = messageRepos({ byId: publicLive, messages: [{ id: "m1" }] });
    const controller = attach(new MessageController(), repos);
    const catchup = await controller.catchup("c1", "live1", req(), res);
    assert.deepEqual(catchup, [{ id: "m1" }]);
    const sent = await controller.send(req({ body: [{ churchId: "other", conversationId: "live1", content: "hi", personId: "pHack" }] }), res);
    assertCalledWithMatching(repos.message.save, { personId: null, churchId: "c1", content: "hi" });
    assert.equal((sent as Message[]).length, 1);
    assertObjectContains((sent as Message[])[0], { personId: null, churchId: "c1" });
  });

  it("401s catchup against a group or DM conversation", async () => {
    for (const conv of [groupConv, dmConv]) {
      const repos = messageRepos({ byId: conv });
      const controller = attach(new MessageController(), repos);
      assert.equal(status(await controller.catchup("c1", conv.id, req(), res)), 401);
      assert.equal(repos.message.loadForConversation.mock.callCount(), 0);
    }
  });

  it("401s send to a legacy non-livestream row that has allowAnonymousPosts", async () => {
    const repos = messageRepos({ byId: legacyFlag });
    const controller = attach(new MessageController(), repos);
    const result = await controller.send(req({ body: [{ churchId: "c1", conversationId: "leg1", content: "hi" }] }), res);
    assert.equal(status(result), 401);
    assert.equal(repos.message.save.mock.callCount(), 0);
  });

  it("401s loadById for a message in a group conversation", async () => {
    const repos = messageRepos({ byId: groupConv, message: { id: "m9", conversationId: "grp1" } });
    const controller = attach(new MessageController(), repos);
    assert.equal(status(await controller.loadById("c1", "m9", req(), res)), 401);
  });
});

describe("ConnectionController", () => {
  it("allows anon join/list/leave on a public streamingLive room", async () => {
    const repos = connectionRepos({ byId: publicLive, byIdOnly: publicLive });
    const controller = attach(new ConnectionController(), repos);
    const listed = await controller.load("c1", "live1", req(), res);
    assert.deepEqual(listed, [{ id: "cn1", displayName: "Anonymous_1" }]);
    const saved = await controller.save(req({ body: [{ churchId: "attacker", conversationId: "live1", displayName: "Anonymous " }] }), res);
    assertCalledWithMatching(repos.connection.save, { churchId: "c1", conversationId: "live1" });
    assert.equal((saved as Connection[])[0].churchId, "c1");
    const left = await controller.leaveRoom("c1", "live1", "sock1", req(), res);
    assert.deepEqual(left, { success: true });
  });

  it("lists only id and displayName so socketIds, personIds and IPs stay private", async () => {
    const repos = connectionRepos({ byId: publicLive, connections: [{ id: "cn1", displayName: "Pat", socketId: "sock1", personId: "p9", ipAddress: "1.2.3.4", churchId: "c1" }] });
    const controller = attach(new ConnectionController(), repos);
    assert.deepEqual(await controller.load("c1", "live1", req(), res), [{ id: "cn1", displayName: "Pat" }]);
  });

  it("401s anon catchup-style join against a group or DM conversation", async () => {
    for (const conv of [groupConv, dmConv]) {
      const repos = connectionRepos({ byId: conv, byIdOnly: conv });
      const controller = attach(new ConnectionController(), repos);
      assert.equal(status(await controller.load("c1", conv.id, req(), res)), 401);
      assert.equal(status(await controller.save(req({ body: [{ churchId: "c1", conversationId: conv.id }] }), res)), 401);
      assert.equal(repos.connection.save.mock.callCount(), 0);
    }
  });

  it("ignores body churchId and stamps the conversation church", async () => {
    const repos = connectionRepos({ byIdOnly: publicLive });
    const controller = attach(new ConnectionController(), repos);
    await controller.save(req({ body: [{ churchId: "evilChurch", conversationId: "live1", socketId: "s1" }] }), res);
    assertCalledWithMatching(repos.connection.save, { churchId: "c1" });
    assertCalledWith(repos.conversation.loadByIdOnly, "live1");
  });

  // The batch used to be authorized inside the write loop, so entry 1 was already persisted (and its
  // attendance broadcast) by the time entry 2 was rejected.
  it("writes nothing when a later entry in the batch is unauthorized", async () => {
    const repos = connectionRepos();
    repos.conversation.loadByIdOnly = mock.fn(async (id: string) => (id === "live1" ? publicLive : groupConv));
    const controller = attach(new ConnectionController(), repos);
    const result = await controller.save(req({
      body: [
        { conversationId: "live1", socketId: "s1" },
        { conversationId: "grp1", socketId: "s2" }
      ]
    }), res);
    assert.equal(status(result), 401);
    assert.equal(repos.connection.save.mock.callCount(), 0);
    assert.equal(deliveryHelper.sendAttendance.mock.callCount(), 0);
  });

  it("rolls back the rows it created when a later save fails", async () => {
    const repos = connectionRepos({ byIdOnly: publicLive });
    let calls = 0;
    repos.connection.save = mock.fn(async (c: Connection) => {
      calls++;
      if (calls === 2) throw new Error("db down");
      return { ...c, id: `cn${calls}` };
    });
    const controller = attach(new ConnectionController(), repos);
    await assert.rejects(controller.save(req({
      body: [
        { conversationId: "live1", socketId: "s1" },
        { conversationId: "live1", socketId: "s2" }
      ]
    }), res), (e: Error) => e.message.includes("db down"));
    assert.equal(repos.connection.delete.mock.callCount(), 1);
    assertCalledWith(repos.connection.delete, "c1", "cn1");
    assert.equal(deliveryHelper.sendAttendance.mock.callCount(), 0);
  });

  it("broadcasts attendance once per room, after every row is written", async () => {
    const repos = connectionRepos({ byIdOnly: publicLive });
    const controller = attach(new ConnectionController(), repos);
    await controller.save(req({
      body: [
        { conversationId: "live1", socketId: "s1" },
        { conversationId: "live1", socketId: "s2" }
      ]
    }), res);
    assert.equal(repos.connection.save.mock.callCount(), 2);
    assert.equal(deliveryHelper.sendAttendance.mock.callCount(), 1);
    assertCalledWith(deliveryHelper.sendAttendance, "c1", "live1");
    assert.equal(deliveryHelper.sendBlockedIps.mock.callCount(), 1);
  });

  it("drops a connection id that belongs to a different socket instead of updating it", async () => {
    const repos = connectionRepos({ byIdOnly: publicLive, existingConnection: { id: "victim", churchId: "c1", conversationId: "live1", socketId: "victimSocket", displayName: "Pastor" } });
    const controller = attach(new ConnectionController(), repos);
    await controller.save(req({ body: [{ id: "victim", conversationId: "live1", socketId: "attackerSocket", displayName: "Pastor" }] }), res);
    assert.equal(repos.connection.save.mock.calls[0].arguments[0].id, undefined);
    assertCalledWithMatching(repos.connection.save, { socketId: "attackerSocket" });
  });

  it("keeps a connection id that already belongs to the same socket and room", async () => {
    const repos = connectionRepos({ byIdOnly: publicLive, existingConnection: { id: "mine", churchId: "c1", conversationId: "live1", socketId: "s1", displayName: "Old" } });
    const controller = attach(new ConnectionController(), repos);
    await controller.save(req({ body: [{ id: "mine", conversationId: "live1", socketId: "s1", displayName: "New" }] }), res);
    assertCalledWithMatching(repos.connection.save, { id: "mine", displayName: "New" });
    assert.equal(repos.connection.delete.mock.callCount(), 0);
  });

  it("setName only updates connections on public livestream rooms", async () => {
    const repos = connectionRepos({
      socketConnections: [
        { id: "a", churchId: "c1", conversationId: "live1", displayName: "Old" },
        { id: "b", churchId: "c1", conversationId: "grp1", displayName: "Old" }
      ]
    });
    repos.conversation.loadById = mock.fn(async (_churchId: string, id: string) => id === "live1" ? publicLive : groupConv);
    const controller = attach(new ConnectionController(), repos);
    await controller.setName(req({ body: { socketId: "s1", name: "Pat" } }), res);
    assert.equal(repos.connection.save.mock.callCount(), 1);
    assertCalledWithMatching(repos.connection.save, { id: "a", displayName: "Pat" });
  });

  it("401s setName when every connection is a private room", async () => {
    const repos = connectionRepos({ socketConnections: [{ id: "b", churchId: "c1", conversationId: "grp1" }] });
    repos.conversation.loadById = mock.fn(async (_churchId: string, _id: string): Promise<Conversation | null> => groupConv);
    const controller = attach(new ConnectionController(), repos);
    const result = await controller.setName(req({ body: { socketId: "s1", name: "Pat" } }), res);
    assert.equal(status(result), 401);
    assert.equal(repos.connection.save.mock.callCount(), 0);
  });

  it("401s an authenticated same-church client without chat.host joining host chat", async () => {
    const repos = connectionRepos({ byIdOnly: hostConv, byId: hostConv });
    const controller = attach(new ConnectionController(), repos, { au: memberAu() });
    const result = await controller.save(req({ body: [{ churchId: "ignored", conversationId: "host1" }] }), res);
    assert.equal(status(result), 401);
    assert.equal(repos.connection.save.mock.callCount(), 0);
  });

  it("allows a chat.host client to join host chat", async () => {
    const repos = connectionRepos({ byIdOnly: hostConv, byId: hostConv });
    const controller = attach(new ConnectionController(), repos, { au: hostAu() });
    await controller.save(req({ body: [{ churchId: "ignored", conversationId: "host1" }] }), res);
    assertCalledWithMatching(repos.connection.save, { churchId: "c1" });
  });

  it("401s a different church's authenticated client joining host chat", async () => {
    const repos = connectionRepos({ byIdOnly: hostConv, byId: hostConv });
    const controller = attach(new ConnectionController(), repos, { au: hostAu("c2") });
    const result = await controller.save(req({ body: [{ churchId: "c2", conversationId: "host1" }] }), res);
    assert.equal(status(result), 401);
    assert.equal(repos.connection.save.mock.callCount(), 0);
  });
});
