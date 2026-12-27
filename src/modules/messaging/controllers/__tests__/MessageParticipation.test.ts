import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type express from "express";
import type { Conversation, Message, MessageReaction, PrivateMessage } from "../../models/index.js";
import { assertCalledWith, assertCalledWithMatching } from "../../../../__tests__/assertHelpers.js";

// Same shape as PublicChatAccess.test.ts: only infrastructure is stubbed, so the real
// MessagingBaseController / canParticipate gates run.
mock.module("../../../../shared/infrastructure/index.js", { exports: { BaseController: class { constructor(_module?: string) {} } } });
mock.module("../../repositories/index.js", { exports: { Repos: class {} } });
mock.module("@churchapps/apihelper", { exports: { ArrayHelper: { getOne: mock.fn() }, EncryptionHelper: { decrypt: mock.fn() } } });
const deliveryHelper = { sendConversationMessages: mock.fn(), sendAttendance: mock.fn(), sendBlockedIps: mock.fn() };
mock.module("../../helpers/DeliveryHelper.js", { exports: { DeliveryHelper: deliveryHelper } });
const checkShouldNotify = mock.fn(async (_conversation: Conversation, _message: Message, _sender: string) => {});
mock.module("../../helpers/NotificationHelper.js", { exports: { NotificationHelper: { checkShouldNotify } } });
mock.module("../../../../shared/helpers/Permissions.js", { exports: { Permissions: { content: { edit: "contentEdit" }, tasks: { view: "tasksView" }, chat: { host: "chatHost" }, people: { edit: "peopleEdit", viewConfidentialNotes: "peopleViewConfidentialNotes" } } } });
// The post gate reads the group's per-feed toggles through the membership gateway (lazy import in the controller).
type GroupRow = { id: string; discussionsEnabled?: boolean; announcementsEnabled?: boolean };
let mockLoadGroup = mock.fn(async (..._args: [string, string]): Promise<GroupRow | null> => ({ id: "g1" }));
mock.module("../../../../shared/modules/MembershipModuleGateway.js", { exports: { getMembershipModuleGateway: () => ({ loadGroup: (...args: [string, string]) => mockLoadGroup(...args) }) } });
// workflowCard notes check the card through the doing gateway (lazy import in the controller).
type TaskRow = { id: string; assignedToType: string; assignedToId: string; createdByType?: string; createdById?: string };
let mockLoadTask = mock.fn(async (..._args: [string, string]): Promise<TaskRow | null> => null);
mock.module("../../../../shared/modules/DoingModuleGateway.js", { exports: { getDoingModuleGateway: () => ({ loadTask: (...args: [string, string]) => mockLoadTask(...args) }) } });

const { MessageController } = await import("../MessageController.js");
const { ConversationController } = await import("../ConversationController.js");
type MessageController = InstanceType<typeof MessageController>;
type ConversationController = InstanceType<typeof ConversationController>;

interface ControllerOpts {
  conversation?: Conversation | null;
  message?: Message;
  privateMessage?: PrivateMessage;
  privateMessageByConversation?: PrivateMessage;
  personId?: string;
  churchId?: string;
  groupIds?: string[];
  leaderGroupIds?: string[];
  access?: string[];
}

type JsonResult = { obj?: unknown; status?: number; added?: boolean };
type StartBody = { groupId: string; contentType: string; contentId: string; title: string; comment: string };
const emptyRes = {} as express.Response;

let sendMock = deliveryHelper.sendConversationMessages;

const groupConv: Conversation = { id: "grp1", churchId: "c1", contentType: "group", contentId: "g1", allowAnonymousPosts: false, visibility: "public" };
const announceConv: Conversation = { id: "ann1", churchId: "c1", contentType: "groupAnnouncement", contentId: "g1", allowAnonymousPosts: false, visibility: "public" };
const dmConv: Conversation = { id: "dm1", churchId: "c1", contentType: "privateMessage", contentId: "pm1", allowAnonymousPosts: false, visibility: "hidden" };
const publicLive: Conversation = { id: "live1", churchId: "c1", contentType: "streamingLive", contentId: "svc1", allowAnonymousPosts: true, visibility: "public" };
const hostConv: Conversation = { id: "host1", churchId: "c1", contentType: "streamingLiveHost", contentId: "svc1", allowAnonymousPosts: false, visibility: "public" };

function makeController(opts: ControllerOpts = {}) {
  const repos = {
    conversation: {
      loadById: mock.fn(async () => opts.conversation ?? null),
      convertToModel: (c: Conversation) => c,
      updateStats: mock.fn(async (): Promise<void> => undefined)
    },
    message: {
      loadById: mock.fn(async () => opts.message ?? { id: "m1", conversationId: opts.conversation?.id, personId: "p2" }),
      save: mock.fn(async (m: Message) => ({ ...m, id: m.id ?? "mNew" })),
      convertAllToModel: (rows: Message[]) => rows
    },
    privateMessage: { loadById: mock.fn(async () => opts.privateMessage ?? null), loadByConversationId: mock.fn(async () => opts.privateMessageByConversation ?? null) },
    messageReaction: {
      loadOne: mock.fn(async (): Promise<MessageReaction | null> => null),
      create: mock.fn(async (m: MessageReaction) => ({ ...m, id: "rx1" })),
      delete: mock.fn(async (): Promise<void> => undefined)
    }
  };
  const au = {
    id: "u1",
    churchId: "c1",
    personId: opts.personId ?? "p1",
    firstName: "Test",
    lastName: "User",
    groupIds: opts.groupIds ?? [],
    leaderGroupIds: opts.leaderGroupIds ?? [],
    checkAccess: (perm: string) => (opts.access ?? []).includes(perm)
  };
  const controller = new MessageController();
  Object.assign(controller, {
    repos,
    actionWrapper: (_req: express.Request, _res: express.Response, action: (a: typeof au) => unknown) => action(au),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return { controller, repos };
}

const post = async (controller: MessageController, conversationId: string) => (await controller.save({ body: [{ conversationId, content: "hi" }] } as express.Request<{}, {}, Message[]>, emptyRes)) as JsonResult;

beforeEach(() => {
  // mockReset → fresh mock.fns (a reset Jest mock returns undefined until given an implementation).
  sendMock = deliveryHelper.sendConversationMessages = mock.fn();
  checkShouldNotify.mock.resetCalls();
  mockLoadGroup = mock.fn<(...args: [string, string]) => Promise<GroupRow | null>>();
  mockLoadGroup.mock.mockImplementation(async () => ({ id: "g1" }));
  mockLoadTask = mock.fn<(...args: [string, string]) => Promise<TaskRow | null>>();
});

describe("MessageController.save participation gate", () => {
  it("401s a member posting into a group they are not in", async () => {
    const { controller, repos } = makeController({ conversation: groupConv, groupIds: ["other"] });
    assert.equal((await post(controller, "grp1")).status, 401);
    assert.equal(repos.message.save.mock.callCount(), 0);
    assert.equal(sendMock.mock.callCount(), 0);
  });

  it("401s a member posting into a DM they are not part of", async () => {
    const { controller, repos } = makeController({ conversation: dmConv, privateMessage: { fromPersonId: "pX", toPersonId: "pY" } });
    assert.equal((await post(controller, "dm1")).status, 401);
    assert.equal(repos.message.save.mock.callCount(), 0);
    assert.equal(sendMock.mock.callCount(), 0);
  });

  it("401s content.edit staff posting into a DM they are not part of", async () => {
    const { controller, repos } = makeController({ conversation: dmConv, privateMessage: { fromPersonId: "pX", toPersonId: "pY" }, access: ["contentEdit"] });
    assert.equal((await post(controller, "dm1")).status, 401);
    assert.equal(repos.message.save.mock.callCount(), 0);
  });

  it("401s a member posting into the host room without chat.host", async () => {
    const { controller, repos } = makeController({ conversation: hostConv });
    assert.equal((await post(controller, "host1")).status, 401);
    assert.equal(repos.message.save.mock.callCount(), 0);
    assert.equal(sendMock.mock.callCount(), 0);
  });

  it("401s a post to a conversation that does not exist", async () => {
    const { controller, repos } = makeController({ conversation: null });
    assert.equal((await post(controller, "missing")).status, 401);
    assert.equal(repos.message.save.mock.callCount(), 0);
  });

  it("allows a participant to post into a DM whose contentId is a person id, as clients create them", async () => {
    const personKeyed = { ...dmConv, contentId: "pY" };
    const dm = makeController({ conversation: personKeyed, privateMessageByConversation: { fromPersonId: "pY", toPersonId: "p1" } });
    await post(dm.controller, "dm1");
    assertCalledWith(dm.repos.privateMessage.loadByConversationId, "c1", "dm1");
    assertCalledWithMatching(dm.repos.message.save, { personId: "p1" });
  });

  it("allows a member to post into their own group, their DM, and the public livestream room", async () => {
    const own = makeController({ conversation: groupConv, groupIds: ["g1"] });
    await post(own.controller, "grp1");
    assertCalledWithMatching(own.repos.message.save, { personId: "p1", content: "hi" });

    const dm = makeController({ conversation: dmConv, privateMessage: { fromPersonId: "p1", toPersonId: "pY" } });
    await post(dm.controller, "dm1");
    assertCalledWithMatching(dm.repos.message.save, { personId: "p1" });

    const live = makeController({ conversation: publicLive });
    await post(live.controller, "live1");
    assertCalledWithMatching(live.repos.message.save, { personId: "p1" });
  });

  it("allows a chat.host caller to post into the host room", async () => {
    const { controller, repos } = makeController({ conversation: hostConv, access: ["chatHost"] });
    await post(controller, "host1");
    assertCalledWithMatching(repos.message.save, { personId: "p1", content: "hi" });
  });

  it("still lets an author edit their own message without a participation check", async () => {
    const { controller, repos } = makeController({
      conversation: groupConv,
      groupIds: ["other"],
      message: { id: "m1", conversationId: "grp1", personId: "p1" }
    });
    await controller.save({ body: [{ id: "m1", conversationId: "grp1", content: "edited" }] } as express.Request<{}, {}, Message[]>, emptyRes);
    assertCalledWithMatching(repos.message.save, { id: "m1", personId: "p1", content: "edited" });
  });
});

describe("MessageController batch delivery", () => {
  it("keeps the batch in order and only notifies for new posts", async () => {
    const { controller, repos } = makeController({
      conversation: groupConv,
      groupIds: ["g1"],
      message: { id: "m1", conversationId: "grp1", personId: "p1", displayName: "Original" }
    });
    const body = [
      { conversationId: "grp1", content: "new" },
      { conversationId: "grp1", id: "m1", content: "edit" },
      { conversationId: "grp1", content: "follow", messageType: "subscription" }
    ];
    const result = await controller.save({ body } as express.Request<{}, {}, Message[]>, emptyRes) as Message[];
    assert.deepEqual(result.map(message => message.content), ["new", "edit", "follow"]);
    assert.equal(result[1].displayName, "Original");
    assert.equal(repos.conversation.updateStats.mock.callCount(), 3);
    assert.equal(sendMock.mock.callCount(), 6);
    assert.equal(checkShouldNotify.mock.callCount(), 1);
    assertCalledWith(checkShouldNotify, groupConv, result[0], "p1");
  });

  it("validates the entire batch before saving or delivering the first message", async () => {
    const { controller, repos } = makeController({ conversation: groupConv, groupIds: ["g1"] });
    const body = [{ conversationId: "grp1", content: "new" }, { conversationId: "grp1", id: "m1", content: "other author's post" }];
    const result = await controller.save({ body } as express.Request<{}, {}, Message[]>, emptyRes) as JsonResult;
    assert.equal(result.status, 401);
    assert.equal(repos.message.save.mock.callCount(), 0);
    assert.equal(sendMock.mock.callCount(), 0);
    assert.equal(checkShouldNotify.mock.callCount(), 0);
  });
});

describe("MessageController.save group feed toggles", () => {
  const react = async (controller: MessageController) => (await controller.toggleReaction("m1", { body: { emoji: "👍" } } as express.Request<{}, {}, { emoji: string }>, emptyRes)) as JsonResult;

  it("401s a non-leader member posting an announcement, allows a leader", async () => {
    const member = makeController({ conversation: announceConv, groupIds: ["g1"] });
    assert.equal((await post(member.controller, "ann1")).status, 401);
    assert.equal(member.repos.message.save.mock.callCount(), 0);

    const leader = makeController({ conversation: announceConv, groupIds: ["g1"], leaderGroupIds: ["g1"] });
    await post(leader.controller, "ann1");
    assertCalledWithMatching(leader.repos.message.save, { personId: "p1", content: "hi" });
  });

  it("401s a member posting to discussions when the group has discussions turned off", async () => {
    mockLoadGroup.mock.mockImplementation(async () => ({ id: "g1", discussionsEnabled: false }));
    const { controller, repos } = makeController({ conversation: groupConv, groupIds: ["g1"], leaderGroupIds: ["g1"] });
    assert.equal((await post(controller, "grp1")).status, 401);
    assert.equal(repos.message.save.mock.callCount(), 0);
    assertCalledWith(mockLoadGroup, "c1", "g1");
  });

  it("401s a leader posting an announcement when the group has announcements turned off", async () => {
    mockLoadGroup.mock.mockImplementation(async () => ({ id: "g1", announcementsEnabled: false }));
    const { controller, repos } = makeController({ conversation: announceConv, groupIds: ["g1"], leaderGroupIds: ["g1"] });
    assert.equal((await post(controller, "ann1")).status, 401);
    assert.equal(repos.message.save.mock.callCount(), 0);
  });

  it("still allows discussions when only announcements are off, and vice versa", async () => {
    mockLoadGroup.mock.mockImplementation(async () => ({ id: "g1", announcementsEnabled: false }));
    const disc = makeController({ conversation: groupConv, groupIds: ["g1"] });
    await post(disc.controller, "grp1");
    assert.ok(disc.repos.message.save.mock.callCount() > 0);

    mockLoadGroup.mock.mockImplementation(async () => ({ id: "g1", discussionsEnabled: false }));
    const ann = makeController({ conversation: announceConv, groupIds: ["g1"], leaderGroupIds: ["g1"] });
    await post(ann.controller, "ann1");
    assert.ok(ann.repos.message.save.mock.callCount() > 0);
  });

  it("401s a post when the group no longer exists", async () => {
    mockLoadGroup.mock.mockImplementation(async () => null);
    const { controller, repos } = makeController({ conversation: groupConv, groupIds: ["g1"] });
    assert.equal((await post(controller, "grp1")).status, 401);
    assert.equal(repos.message.save.mock.callCount(), 0);
  });

  it("lets content.edit staff post regardless of the toggles", async () => {
    mockLoadGroup.mock.mockImplementation(async () => ({ id: "g1", discussionsEnabled: false, announcementsEnabled: false }));
    const { controller, repos } = makeController({ conversation: announceConv, access: ["contentEdit"] });
    await post(controller, "ann1");
    assert.ok(repos.message.save.mock.callCount() > 0);
  });

  it("still lets a member react in a feed they cannot post to", async () => {
    mockLoadGroup.mock.mockImplementation(async () => ({ id: "g1", discussionsEnabled: false }));
    const disc = makeController({ conversation: groupConv, groupIds: ["g1"], message: { id: "m1", conversationId: "grp1", personId: "p2" } });
    assert.equal((await react(disc.controller)).added, true);
    assert.ok(disc.repos.messageReaction.create.mock.callCount() > 0);

    const ann = makeController({ conversation: announceConv, groupIds: ["g1"], message: { id: "m1", conversationId: "ann1", personId: "p2" } });
    assert.equal((await react(ann.controller)).added, true);
    assert.ok(ann.repos.messageReaction.create.mock.callCount() > 0);
  });
});

describe("ConversationController seeding group feeds", () => {
  function makeConversationController(opts: ControllerOpts = {}) {
    const repos = {
      conversation: {
        save: mock.fn(async (c: Conversation) => ({ ...c, id: c.id || "new1" })),
        updateStats: mock.fn(async (): Promise<void> => undefined),
        convertToModel: (c: Conversation) => c,
        convertAllToModel: (rows: Conversation[]) => rows
      },
      message: { save: mock.fn(async (m: Message) => ({ ...m, id: "mNew" })) }
    };
    const au = {
      id: "u1",
      churchId: opts.churchId ?? "c1",
      personId: "p1",
      firstName: "Test",
      lastName: "User",
      groupIds: opts.groupIds ?? [],
      leaderGroupIds: opts.leaderGroupIds ?? [],
      checkAccess: (perm: string) => (opts.access ?? []).includes(perm)
    };
    const controller = new ConversationController();
    Object.assign(controller, {
      repos,
      actionWrapper: (_req: express.Request, _res: express.Response, action: (a: typeof au) => unknown) => action(au),
      json: (obj: unknown, status: number) => ({ obj, status })
    });
    return { controller, repos };
  }
  const seed = async (controller: ConversationController, contentType: string) => (await controller.save({ body: [{ contentType, contentId: "g1", groupId: "g1", title: "t", visibility: "hidden" }] } as express.Request<{}, {}, Conversation[]>, emptyRes)) as JsonResult;
  const start = async (controller: ConversationController, contentType: string) => (await controller.start({ body: { contentType, contentId: "g1", groupId: "g1", title: "t", comment: "hi" } } as express.Request<{}, {}, StartBody>, emptyRes)) as JsonResult;

  it("401s a non-leader member creating the announcement conversation", async () => {
    const { controller, repos } = makeConversationController({ groupIds: ["g1"] });
    assert.equal((await seed(controller, "groupAnnouncement")).status, 401);
    assert.equal((await start(controller, "groupAnnouncement")).status, 401);
    assert.equal(repos.conversation.save.mock.callCount(), 0);
  });

  it("401s a member creating the discussion conversation when discussions are off", async () => {
    mockLoadGroup.mock.mockImplementation(async () => ({ id: "g1", discussionsEnabled: false }));
    const { controller, repos } = makeConversationController({ groupIds: ["g1"] });
    assert.equal((await seed(controller, "group")).status, 401);
    assert.equal((await start(controller, "group")).status, 401);
    assert.equal(repos.conversation.save.mock.callCount(), 0);
  });

  it("401s a signed-out caller creating any conversation", async () => {
    const { controller, repos } = makeConversationController({ churchId: "" });
    const res = (await controller.save({ body: [{ contentType: "privateMessage", contentId: "x", title: "anon" }] } as express.Request<{}, {}, Conversation[]>, emptyRes)) as JsonResult;
    assert.equal(res.status, 401);
    assert.equal(repos.conversation.save.mock.callCount(), 0);
  });

  it("401s a non-member creating a group conversation", async () => {
    const { controller, repos } = makeConversationController({ groupIds: ["other"] });
    assert.equal((await seed(controller, "group")).status, 401);
    assert.equal(repos.conversation.save.mock.callCount(), 0);
  });

  it("lets a member seed discussions and a leader seed announcements when enabled", async () => {
    const member = makeConversationController({ groupIds: ["g1"] });
    await seed(member.controller, "group");
    assertCalledWithMatching(member.repos.conversation.save, { contentType: "group", churchId: "c1" });

    const leader = makeConversationController({ groupIds: ["g1"], leaderGroupIds: ["g1"] });
    await start(leader.controller, "groupAnnouncement");
    assertCalledWithMatching(leader.repos.conversation.save, { contentType: "groupAnnouncement" });
    assert.ok(leader.repos.message.save.mock.callCount() > 0);
  });
});

describe("MessageController.save workflowCard notes", () => {
  const cardConv: Conversation = { id: "card1", churchId: "c1", contentType: "workflowCard", contentId: "t1", allowAnonymousPosts: false, visibility: "hidden" };

  it("lets the person the card is assigned to post without content.edit", async () => {
    mockLoadTask.mock.mockImplementation(async () => ({ id: "t1", assignedToType: "person", assignedToId: "p1" }));
    const { controller, repos } = makeController({ conversation: cardConv });
    await post(controller, "card1");
    assert.ok(repos.message.save.mock.callCount() > 0);
    assertCalledWith(mockLoadTask, "c1", "t1");
  });

  it("lets a member of the assigned group post", async () => {
    mockLoadTask.mock.mockImplementation(async () => ({ id: "t1", assignedToType: "group", assignedToId: "g9" }));
    const { controller, repos } = makeController({ conversation: cardConv, groupIds: ["g9"] });
    await post(controller, "card1");
    assert.ok(repos.message.save.mock.callCount() > 0);
  });

  it("lets tasks.view staff post", async () => {
    mockLoadTask.mock.mockImplementation(async () => ({ id: "t1", assignedToType: "person", assignedToId: "pX" }));
    const { controller, repos } = makeController({ conversation: cardConv, access: ["tasksView"] });
    await post(controller, "card1");
    assert.ok(repos.message.save.mock.callCount() > 0);
  });

  it("401s an unrelated user", async () => {
    mockLoadTask.mock.mockImplementation(async () => ({ id: "t1", assignedToType: "person", assignedToId: "pX", createdByType: "person", createdById: "pY" }));
    const { controller, repos } = makeController({ conversation: cardConv, groupIds: ["g1"] });
    assert.equal((await post(controller, "card1")).status, 401);
    assert.equal(repos.message.save.mock.callCount(), 0);
  });

  it("401s when the card is missing", async () => {
    const { controller, repos } = makeController({ conversation: cardConv, access: ["tasksView"] });
    assert.equal((await post(controller, "card1")).status, 401);
    assert.equal(repos.message.save.mock.callCount(), 0);
  });
});

describe("MessageController.save task notes", () => {
  const taskConv: Conversation = { id: "task1", churchId: "c1", contentType: "task", contentId: "t1", allowAnonymousPosts: false, visibility: "hidden" };

  it("lets the assignee post without content.edit", async () => {
    mockLoadTask.mock.mockImplementation(async () => ({ id: "t1", assignedToType: "person", assignedToId: "p1" }));
    const { controller, repos } = makeController({ conversation: taskConv });
    await post(controller, "task1");
    assert.ok(repos.message.save.mock.callCount() > 0);
    assertCalledWith(mockLoadTask, "c1", "t1");
  });

  it("lets a member of the assigned group post", async () => {
    mockLoadTask.mock.mockImplementation(async () => ({ id: "t1", assignedToType: "group", assignedToId: "g9" }));
    const { controller, repos } = makeController({ conversation: taskConv, groupIds: ["g9"] });
    await post(controller, "task1");
    assert.ok(repos.message.save.mock.callCount() > 0);
  });

  it("401s an unrelated user", async () => {
    mockLoadTask.mock.mockImplementation(async () => ({ id: "t1", assignedToType: "person", assignedToId: "pX", createdByType: "person", createdById: "pY" }));
    const { controller, repos } = makeController({ conversation: taskConv, groupIds: ["g1"] });
    assert.equal((await post(controller, "task1")).status, 401);
    assert.equal(repos.message.save.mock.callCount(), 0);
  });
});

describe("message authorship and conversation", () => {
  it("always saves a new message as the caller", async () => {
    const { controller, repos } = makeController({ conversation: groupConv, groupIds: ["g1"] });
    await controller.save({ body: [{ conversationId: "grp1", content: "hi", personId: "pastor" }] } as express.Request<{}, {}, Message[]>, emptyRes);
    assertCalledWithMatching(repos.message.save, { personId: "p1", displayName: "Test User" });
  });

  it("keeps an edited message in its own conversation", async () => {
    const { controller, repos } = makeController({ conversation: groupConv, groupIds: ["g1"], message: { id: "m1", conversationId: "grp1", personId: "p1" } });
    await controller.save({ body: [{ id: "m1", conversationId: "someOtherThread", content: "edited" }] } as express.Request<{}, {}, Message[]>, emptyRes);
    assertCalledWithMatching(repos.message.save, { id: "m1", conversationId: "grp1" });
  });

  it("does not open a task thread or fill another group's feed for someone without access", async () => {
    const save = mock.fn(async (c: Conversation) => ({ ...c, id: "cNew" }));
    const au = { id: "u1", churchId: "c1", personId: "p1", groupIds: ["g1"], leaderGroupIds: [] as string[], checkAccess: () => false };
    const controller = new ConversationController();
    Object.assign(controller, {
      repos: { conversation: { save, convertAllToModel: (rows: Conversation[]) => rows } },
      actionWrapper: (_req: express.Request, _res: express.Response, action: (a: typeof au) => unknown) => action(au),
      json: (obj: unknown, status: number) => ({ obj, status })
    });
    const open = async (body: Conversation) => (await controller.save({ body: [body] } as express.Request<{}, {}, Conversation[]>, emptyRes)) as JsonResult;
    assert.equal((await open({ contentType: "task", contentId: "t1", title: "x" })).status, 401);
    assert.equal((await open({ contentType: "other", contentId: "1", groupId: "g2", title: "x" })).status, 401);
    assert.equal(save.mock.callCount(), 0);
    await open({ contentType: "privateMessage", contentId: "p2", title: "x" });
    assert.equal(save.mock.callCount(), 1);
  });
});
