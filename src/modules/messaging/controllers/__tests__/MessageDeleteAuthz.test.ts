import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type { Request, Response } from "express";
import type { AuthenticatedUser } from "@churchapps/apihelper";
import type { Conversation, Message, PrivateMessage } from "../../models/index.js";
import { assertCalledWith, assertCalledWithMatching } from "../../../../__tests__/assertHelpers.js";

// The mocked Permissions below are plain strings, so the stub's checks pass strings to checkAccess.
type PermissionChecker = { checkAccess(perm: unknown): boolean };

mock.module("../MessagingBaseController.js", {
  exports: {
    MessagingBaseController: class {
      async writeAuditLog() {}
      json(obj: unknown, status: number) { return { obj, status }; }
      isPersonNote(contentType?: string) { return contentType === "person" || contentType === "personConfidential"; }
      canViewPersonNotes(au: PermissionChecker, contentType?: string) {
        if (!au) return false;
        return au.checkAccess(contentType === "personConfidential" ? "peopleViewConfidentialNotes" : "peopleEdit");
      }
      isNote(contentType?: string) { return this.isPersonNote(contentType) || contentType === "groupNote" || contentType === "eventNote"; }
      isEventRequest(contentType?: string) { return contentType === "eventRequest"; }
      async canUseNotes(au: AuthenticatedUser, conv: { contentType?: string }) {
        if (this.isPersonNote(conv?.contentType)) return this.canViewPersonNotes(au, conv.contentType);
        return false;
      }
      isGroupFeed(contentType?: string) { return contentType === "group" || contentType === "groupAnnouncement"; }
      // Membership-only stand-in; the real toggle/leader rules are covered in MessageParticipation.test.ts.
      async canPostToGroupFeed(au: AuthenticatedUser, _contentType: string, contentId?: string) { return !!contentId && !!au?.groupIds?.includes(contentId); }
    }
  }
});
const deliveryHelper = { sendConversationMessages: mock.fn() };
mock.module("../../helpers/DeliveryHelper.js", { exports: { DeliveryHelper: deliveryHelper } });
mock.module("../../helpers/NotificationHelper.js", { exports: { NotificationHelper: { checkShouldNotify: mock.fn() } } });
mock.module("../../../../shared/helpers/Permissions.js", { exports: { Permissions: { content: { edit: "contentEdit" }, people: { edit: "peopleEdit", viewConfidentialNotes: "peopleViewConfidentialNotes" } } } });

const { MessageController } = await import("../MessageController.js");
type MessageController = InstanceType<typeof MessageController>;

let sendMock = deliveryHelper.sendConversationMessages;

// What the stubbed json() hands back, and the shape the result assertions read.
interface JsonStub { obj?: unknown; status?: number }
type SaveRequest = Parameters<MessageController["save"]>[0];

interface ControllerOpts {
  message?: Message;
  conversation?: Conversation;
  privateMessage?: PrivateMessage;
  privateMessageByConversation?: PrivateMessage;
  personId?: string;
  groupIds?: string[];
  leaderGroupIds?: string[];
  access?: string[];
}

function makeController(opts: ControllerOpts = {}) {
  const repos = {
    message: {
      loadById: mock.fn(async () => opts.message ?? { id: "m1", conversationId: "conv1", personId: "p2" }),
      save: mock.fn(async (m: Message) => ({ ...m, id: m.id ?? "m9" })),
      delete: mock.fn(async (): Promise<void> => undefined),
      convertAllToModel: (r: Message[]) => r
    },
    conversation: {
      loadById: mock.fn(async () => opts.conversation),
      convertToModel: (c: Conversation) => c,
      updateStats: mock.fn(async (): Promise<void> => undefined)
    },
    privateMessage: { loadById: mock.fn(async () => opts.privateMessage), loadByConversationId: mock.fn(async () => opts.privateMessageByConversation ?? null) }
  };
  const au = {
    churchId: "c1",
    personId: opts.personId ?? "p1",
    firstName: "Test",
    lastName: "User",
    groupIds: opts.groupIds ?? [],
    leaderGroupIds: opts.leaderGroupIds ?? [],
    // The mocked Permissions hand checkAccess plain strings.
    checkAccess: (perm: unknown) => (opts.access ?? []).some((a) => a === perm)
  } as AuthenticatedUser;
  const controller = new MessageController();
  controller.actionWrapper = (_req, _res, action) => action(au);
  // repos is a partial mock and json() is swapped for a plain stub, so neither matches the real type.
  Object.assign(controller, { repos, json: (obj: unknown, status: number): JsonStub => ({ obj, status }) });
  return { controller, repos };
}

const emptyReq = {} as Request;
const res = {} as Response;

const groupConv = { id: "conv1", contentType: "group", contentId: "g1" };

// mockReset → a fresh mock.fn on the mocked DeliveryHelper.
beforeEach(() => {
  sendMock = deliveryHelper.sendConversationMessages = mock.fn();
});

describe("MessageController.delete authorization", () => {
  it("lets the author delete their own message", async () => {
    const { controller, repos } = makeController({ conversation: groupConv, message: { id: "m1", conversationId: "conv1", personId: "p1" } });
    const result = await controller.delete("m1", emptyReq, res) as JsonStub;
    assertCalledWith(repos.message.delete, "c1", "m1");
    assert.equal(result.status, 200);
    assertCalledWithMatching(sendMock, { action: "deleteMessage" });
  });

  it("lets a group leader delete another member's message in their group", async () => {
    const { controller, repos } = makeController({ conversation: groupConv, leaderGroupIds: ["g1"], groupIds: ["g1"] });
    const result = await controller.delete("m1", emptyReq, res) as JsonStub;
    assertCalledWith(repos.message.delete, "c1", "m1");
    assert.equal(result.status, 200);
  });

  it("lets a leader moderate a groupAnnouncement conversation", async () => {
    const { controller, repos } = makeController({ conversation: { id: "conv1", contentType: "groupAnnouncement", contentId: "g1" }, leaderGroupIds: ["g1"] });
    await controller.delete("m1", emptyReq, res);
    assert.ok(repos.message.delete.mock.callCount() > 0);
  });

  it("rejects a plain group member deleting someone else's message", async () => {
    const { controller, repos } = makeController({ conversation: groupConv, groupIds: ["g1"] });
    const result = await controller.delete("m1", emptyReq, res) as JsonStub;
    assert.equal(result.status, 401);
    assert.equal(repos.message.delete.mock.callCount(), 0);
  });

  it("rejects a leader of another group", async () => {
    const { controller, repos } = makeController({ conversation: groupConv, leaderGroupIds: ["g2"], groupIds: ["g1"] });
    const result = await controller.delete("m1", emptyReq, res) as JsonStub;
    assert.equal(result.status, 401);
    assert.equal(repos.message.delete.mock.callCount(), 0);
  });

  it("never leader-moderates a person-note conversation", async () => {
    const { controller, repos } = makeController({ conversation: { id: "conv1", contentType: "person", contentId: "g1" }, leaderGroupIds: ["g1"], access: ["contentEdit"] });
    const result = await controller.delete("m1", emptyReq, res) as JsonStub;
    assert.equal(result.status, 401);
    assert.equal(repos.message.delete.mock.callCount(), 0);
  });

  it("allows people.edit staff on a person-note conversation", async () => {
    const { controller, repos } = makeController({ conversation: { id: "conv1", contentType: "person", contentId: "p9" }, access: ["peopleEdit"] });
    await controller.delete("m1", emptyReq, res);
    assert.ok(repos.message.delete.mock.callCount() > 0);
  });

  it("allows staff with content.edit anywhere", async () => {
    const { controller, repos } = makeController({ conversation: groupConv, access: ["contentEdit"] });
    const result = await controller.delete("m1", emptyReq, res) as JsonStub;
    assert.equal(result.status, 200);
    assert.ok(repos.message.delete.mock.callCount() > 0);
  });

  it("rejects content.edit staff deleting or editing a private message", async () => {
    const { controller, repos } = makeController({ conversation: { id: "conv1", contentType: "privateMessage", contentId: "p9" }, access: ["contentEdit"] });
    assert.equal((await controller.delete("m1", emptyReq, res) as JsonStub).status, 401);
    assert.equal((await controller.save({ body: [{ id: "m1", conversationId: "conv1", content: "x" }] } as Request, res) as JsonStub).status, 401);
    assert.equal(repos.message.delete.mock.callCount(), 0);
    assert.equal(repos.message.save.mock.callCount(), 0);
  });

  it("404s when the message is missing", async () => {
    const { controller } = makeController({ conversation: groupConv, message: {} });
    const result = await controller.delete("m1", emptyReq, res) as JsonStub;
    assert.equal(result.status, 404);
  });
});

describe("MessageController.save update authorization", () => {
  it("rejects a plain member updating someone else's message", async () => {
    const { controller, repos } = makeController({ conversation: groupConv, groupIds: ["g1"] });
    const req = { body: [{ id: "m1", conversationId: "conv1", content: "hacked" }] } as SaveRequest;
    const result = await controller.save(req, res) as JsonStub;
    assert.equal(result.status, 401);
    assert.equal(repos.message.save.mock.callCount(), 0);
  });

  it("does not let a group leader edit another member's message", async () => {
    const { controller, repos } = makeController({ conversation: groupConv, leaderGroupIds: ["g1"], groupIds: ["g1"] });
    const req = { body: [{ id: "m1", conversationId: "conv1", content: "rewritten" }] } as SaveRequest;
    const result = await controller.save(req, res) as JsonStub;
    assert.equal(result.status, 401);
    assert.equal(repos.message.save.mock.callCount(), 0);
  });

  it("cannot reassign authorship when updating your own message", async () => {
    const { controller, repos } = makeController({ conversation: groupConv, message: { id: "m1", conversationId: "conv1", personId: "p1" } });
    const req = { body: [{ id: "m1", conversationId: "conv1", content: "edited", personId: "p2" }] } as SaveRequest;
    await controller.save(req, res);
    assertCalledWithMatching(repos.message.save, { id: "m1", personId: "p1" });
  });

  it("still creates new messages for the caller", async () => {
    const { controller, repos } = makeController({ conversation: groupConv, groupIds: ["g1"] });
    const req = { body: [{ conversationId: "conv1", content: "hello" }] } as SaveRequest;
    await controller.save(req, res);
    assertCalledWithMatching(repos.message.save, { personId: "p1", content: "hello" });
  });
});
