import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type express from "express";
import type { AuthenticatedUser } from "@churchapps/apihelper";
import type { Conversation, Message } from "../../models/index.js";

type AuditDetails = { before: Partial<Message> | null; after: Partial<Message> | null };
const logMock = mock.fn(async (_req: express.Request, _au: AuthenticatedUser, _category: string, _action: string, _entityType: string, _entityId: string | undefined, _details: AuditDetails): Promise<undefined> => undefined);

// Note edits and deletes go to the membership Audit Log (ChurchAppsSupport#1475); chat stays out.
mock.module("../MessagingBaseController.js", {
  exports: {
    MessagingBaseController: class {
      json(obj: unknown, status: number) { return { obj, status }; }
      isPersonNote(contentType?: string) { return contentType === "person" || contentType === "personConfidential"; }
      isNote(contentType?: string) { return this.isPersonNote(contentType) || contentType === "groupNote" || contentType === "eventNote"; }
      async canUseNotes() { return true; }
      isGroupFeed(contentType?: string) { return contentType === "group" || contentType === "groupAnnouncement"; }
      async canPostToGroupFeed() { return true; }
      writeAuditLog = logMock;
    }
  }
});
mock.module("../../helpers/DeliveryHelper.js", { exports: { DeliveryHelper: { sendConversationMessages: mock.fn() } } });
mock.module("../../helpers/NotificationHelper.js", { exports: { NotificationHelper: { checkShouldNotify: mock.fn() } } });
mock.module("../../../../shared/helpers/Permissions.js", { exports: { Permissions: { content: { edit: "contentEdit" }, people: { edit: "peopleEdit", viewConfidentialNotes: "peopleViewConfidentialNotes" } } } });

const { MessageController } = await import("../MessageController.js");

// The fixture mirrors a raw row, so timeSent is a string.
type NoteRow = Omit<Message, "timeSent"> & { timeSent?: string };

function makeController(conversation: Conversation, message: NoteRow) {
  const repos = {
    message: {
      loadById: mock.fn(async () => message),
      save: mock.fn(async (m: Message) => ({ ...m, id: m.id ?? "m9" })),
      delete: mock.fn(async (): Promise<void> => undefined),
      convertAllToModel: (r: Message[]) => r
    },
    conversation: { loadById: mock.fn(async () => conversation), convertToModel: (c: Conversation) => c, updateStats: mock.fn(async (): Promise<void> => undefined) }
  };
  const au = { id: "u1", churchId: "c1", personId: "p1", firstName: "Test", lastName: "User", groupIds: ["g1"], leaderGroupIds: [] as string[], checkAccess: () => true };
  const controller = new MessageController();
  Object.assign(controller, {
    repos,
    actionWrapper: (_req: express.Request, _res: express.Response, action: (a: typeof au) => unknown) => action(au),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return { controller, repos };
}

const req = <T = null>(body: T = null) => ({ body, params: {}, headers: {}, socket: {} }) as express.Request<{}, {}, T>;
const res = {} as express.Response;
const note: NoteRow = { id: "m1", conversationId: "conv1", personId: "p1", displayName: "Test User", content: "Visited in hospital", timeSent: "2026-11-01" };

describe("Note audit logging", () => {
  beforeEach(() => logMock.mock.resetCalls());

  it("logs a deleted person note with its text", async () => {
    const { controller, repos } = makeController({ id: "conv1", contentType: "person", contentId: "per1" }, note);
    await controller.delete("m1", req(), res);
    assert.ok(repos.message.delete.mock.callCount() > 0);
    assert.equal(logMock.mock.callCount(), 1);
    const [, au, category, action, entityType, entityId, details] = logMock.mock.calls[0].arguments;
    assert.equal(au.churchId, "c1");
    assert.deepEqual({ category, action, entityType, entityId }, { category: "person", action: "note_deleted", entityType: "note", entityId: "per1" });
    assert.equal(details.before.content, "Visited in hospital");
    assert.equal(details.after, null);
  });

  it("logs an edited group note with the previous text", async () => {
    const { controller } = makeController({ id: "conv1", contentType: "groupNote", contentId: "g1" }, note);
    await controller.save(req([{ id: "m1", conversationId: "conv1", content: "Visited at home" }]), res);
    assert.equal(logMock.mock.callCount(), 1);
    const [, , category, action, , entityId, details] = logMock.mock.calls[0].arguments;
    assert.deepEqual({ category, action, entityId }, { category: "group", action: "note_updated", entityId: "g1" });
    assert.equal(details.before.content, "Visited in hospital");
    assert.equal(details.after.content, "Visited at home");
  });

  it("logs a new note as note_saved", async () => {
    const { controller } = makeController({ id: "conv1", contentType: "person", contentId: "per1" }, note);
    await controller.save(req([{ conversationId: "conv1", content: "First visit" }]), res);
    assert.equal(logMock.mock.callCount(), 1);
    const call = logMock.mock.calls[0].arguments;
    assert.equal(call[3], "note_saved");
    assert.equal(call[6].before, null);
  });

  it("does not log group chat", async () => {
    const { controller, repos } = makeController({ id: "conv1", contentType: "group", contentId: "g1" }, note);
    await controller.delete("m1", req(), res);
    await controller.save(req([{ id: "m1", conversationId: "conv1", content: "edited chat" }]), res);
    assert.ok(repos.message.delete.mock.callCount() > 0);
    assert.equal(logMock.mock.callCount(), 0);
  });
});
