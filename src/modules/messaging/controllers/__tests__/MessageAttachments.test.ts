import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type express from "express";
import type { Conversation, Message, PrivateMessage } from "../../models/index.js";

// Only infrastructure and the gateways are stubbed, so the real canPost / canReadConversation gates run.
mock.module("../../../../shared/infrastructure/index.js", { exports: { BaseController: class { constructor(_module?: string) {} } } });
mock.module("../../repositories/index.js", { exports: { Repos: class {} } });
mock.module("@churchapps/apihelper", { exports: { ArrayHelper: { getOne: mock.fn() }, EncryptionHelper: { decrypt: mock.fn() } } });
mock.module("../../helpers/DeliveryHelper.js", { exports: { DeliveryHelper: { sendConversationMessages: mock.fn() } } });
mock.module("../../helpers/NotificationHelper.js", { exports: { NotificationHelper: { checkShouldNotify: mock.fn(async () => {}) } } });
mock.module("../../../../shared/helpers/Permissions.js", { exports: { Permissions: { content: { edit: "contentEdit" }, tasks: { view: "tasksView" }, chat: { host: "chatHost" }, calendars: { admin: "calendarsAdmin" }, people: { edit: "peopleEdit", viewConfidentialNotes: "peopleViewConfidentialNotes" } } } });
mock.module("../../../../shared/modules/MembershipModuleGateway.js", { exports: { getMembershipModuleGateway: () => ({ loadGroup: async () => ({ id: "g1" }) }) } });
mock.module("../../../../shared/modules/DoingModuleGateway.js", { exports: { getDoingModuleGateway: () => ({ loadTask: async () => ({ id: "t1", assignedToType: "person", assignedToId: "p1" }) }) } });

const chatFile = { id: "f1", churchId: "c1", contentType: "chatMessage", contentId: "grp1", fileName: "photo.png", fileType: "image/png", size: 2048, externalId: "ext1" };
type UploadCheck = { provider: string; externalId: string; size: number } | { error: string };
const gateway = {
  loadEvent: mock.fn(async () => ({ approvalStatus: "pending", requestedBy: "p1" })),
  consumeChatUploadRate: mock.fn(async (_personId: string) => true),
  getChatUploadUrl: mock.fn(async (..._args: unknown[]): Promise<object | null> => ({ url: "https://upload.dropbox", fields: {}, key: "k" })),
  verifyChatUpload: mock.fn(async (..._args: unknown[]): Promise<UploadCheck> => ({ provider: "dropbox", externalId: "ext1", size: 2048 })),
  saveChatFile: mock.fn(async (..._args: unknown[]) => chatFile),
  loadChatFile: mock.fn(async (..._args: unknown[]): Promise<typeof chatFile | null> => chatFile),
  getChatFileUrl: mock.fn(async (): Promise<string | null> => "https://dropbox/temp"),
  deleteChatFiles: mock.fn(async (..._args: unknown[]) => {})
};
mock.module("../../../../shared/modules/ContentModuleGateway.js", { exports: { getContentModuleGateway: () => gateway } });

const { MessageController } = await import("../MessageController.js");
const { ConversationController } = await import("../ConversationController.js");

const TOKEN = "0123456789abcdef0123456789abcdef";
const LINK = "[photo.png](https://grace.b1.church/mobile/attachment/f1)";
const res = {} as express.Response;
const conv = (contentType: string, contentId = "g1"): Conversation => ({ id: "grp1", churchId: "c1", contentType, contentId, allowAnonymousPosts: false, visibility: "hidden" });
const pair: PrivateMessage = { id: "pm1", churchId: "c1", fromPersonId: "p1", toPersonId: "p2", conversationId: "grp1" };

interface Opts { conversation?: Conversation; message?: Message; id?: string; personId?: string; groupIds?: string[]; leaderGroupIds?: string[]; access?: string[] }
type JsonResult = { obj: { error?: string }; status: number };

function setup(opts: Opts = {}) {
  const repos = {
    conversation: {
      loadById: mock.fn(async () => opts.conversation ?? conv("group")),
      convertToModel: (c: Conversation) => c,
      updateStats: mock.fn(async () => {}),
      delete: mock.fn(async () => {})
    },
    message: {
      loadById: mock.fn(async () => opts.message ?? {}),
      save: mock.fn(async (m: Message) => ({ ...m, id: m.id ?? "mNew" })),
      delete: mock.fn(async () => {}),
      convertAllToModel: (rows: Message[]) => rows
    },
    privateMessage: { loadById: mock.fn(async (): Promise<null> => null), loadByConversationId: mock.fn(async () => pair) }
  };
  const au = {
    id: opts.id ?? "u1",
    churchId: "c1",
    personId: opts.personId ?? "p1",
    groupIds: opts.groupIds ?? ["g1"],
    leaderGroupIds: opts.leaderGroupIds ?? [],
    checkAccess: (perm: string) => (opts.access ?? []).includes(perm)
  };
  const stubs = {
    repos,
    actionWrapper: (_req: unknown, _res: unknown, action: (a: typeof au) => unknown) => action(au),
    json: (obj: unknown, status: number) => ({ obj, status })
  };
  return { messages: Object.assign(new MessageController(), stubs), conversations: Object.assign(new ConversationController(), stubs), repos };
}
type Controller = ReturnType<typeof setup>["messages"];

const request = <T>(body: T) => ({ body, headers: { origin: "https://grace.b1.church" } }) as unknown as express.Request<{}, {}, T>;
const askUpload = (c: Controller, body = {}) => c.attachmentUploadUrl(request({ conversationId: "grp1", fileName: "photo.png", mimeType: "image/png", size: 2048, ...body }), res) as Promise<JsonResult & { uploadToken: string; upload: object }>;
const attach = (c: Controller, body = {}) => c.attach(request({ conversationId: "grp1", uploadToken: TOKEN, fileName: "photo.png", ...body }), res) as Promise<JsonResult & { id: string }>;
const link = (c: Controller) => c.attachmentLink("f1", request(null), res) as Promise<JsonResult & { url: string }>;

beforeEach(() => {
  for (const fn of Object.values(gateway)) fn.mock.resetCalls();
});

describe("chat attachment upload", () => {
  it("gives a group member an upload link under their own person id", async () => {
    const result = await askUpload(setup().messages);
    assert.match(result.uploadToken, /^[a-f0-9]{32}$/);
    assert.deepEqual(gateway.getChatUploadUrl.mock.calls[0].arguments, ["c1", `/c1/files/chatMessage/grp1/p1/${result.uploadToken}/photo.png`, "image/png", 2048, "https://grace.b1.church"]);
  });

  it("refuses signed-out callers, callers without a person, and people outside the group", async () => {
    for (const opts of [{ id: "" }, { personId: "" }, { groupIds: ["other"] }]) {
      const { messages } = setup(opts);
      assert.equal((await askUpload(messages)).status, 401);
      assert.equal((await attach(messages)).status, 401);
    }
    assert.equal(gateway.getChatUploadUrl.mock.callCount(), 0);
    assert.equal(gateway.saveChatFile.mock.callCount(), 0);
  });

  it("lets only leaders attach to announcements", async () => {
    const conversation = conv("groupAnnouncement");
    assert.equal((await askUpload(setup({ conversation }).messages)).status, 401);
    assert.ok((await askUpload(setup({ conversation, leaderGroupIds: ["g1"] }).messages)).uploadToken);
  });

  it("refuses every other conversation type, even for people who may post there", async () => {
    for (const type of ["groupNote", "person", "eventNote", "task", "workflowCard", "eventRequest", "streamingLiveHost"]) {
      const { messages } = setup({ conversation: conv(type), leaderGroupIds: ["g1"], access: ["contentEdit", "peopleEdit", "chatHost"] });
      assert.equal((await askUpload(messages)).status, 401, type);
      assert.equal((await attach(messages)).status, 401, type);
    }
  });

  it("refuses other file types and files over 10 MB", async () => {
    const { messages } = setup();
    assert.equal((await askUpload(messages, { fileName: "notes.docx", mimeType: "application/msword" })).obj.error, "unsupported_file_type");
    assert.equal((await askUpload(messages, { size: 11 * 1024 * 1024 })).obj.error, "file_too_large");
  });

  it("says so when no storage is connected, the provider fails, or the person uploads too much", async () => {
    const { messages } = setup();
    gateway.getChatUploadUrl.mock.mockImplementationOnce(async () => null);
    assert.equal((await askUpload(messages)).obj.error, "storage_not_connected");
    gateway.getChatUploadUrl.mock.mockImplementationOnce(async () => { throw new Error("down"); });
    assert.equal((await askUpload(messages)).obj.error, "storage_provider_error");
    gateway.consumeChatUploadRate.mock.mockImplementationOnce(async () => false);
    assert.equal((await askUpload(messages)).status, 429);
  });

  it("records a verified upload under a key built from the caller, and refuses a bad one", async () => {
    const { messages } = setup();
    const key = `/c1/files/chatMessage/grp1/p1/${TOKEN}/photo.png`;
    assert.deepEqual(await attach(messages), { id: "f1", fileName: "photo.png", fileType: "image/png", size: 2048 });
    assert.deepEqual(gateway.verifyChatUpload.mock.calls[0].arguments, ["c1", key, "photo.png"]);
    assert.equal(gateway.saveChatFile.mock.calls[0].arguments[2], key);

    gateway.verifyChatUpload.mock.mockImplementationOnce(async () => ({ error: "invalid_file" }));
    assert.equal((await attach(messages)).obj.error, "invalid_file");
    assert.equal((await attach(messages, { uploadToken: "../x" })).status, 400);
    assert.equal(gateway.saveChatFile.mock.callCount(), 1);
  });
});

describe("chat attachment link", () => {
  it("opens for group members and not for others", async () => {
    assert.equal((await link(setup().messages)).url, "https://dropbox/temp");
    assert.equal((await link(setup({ groupIds: [] }).messages)).status, 401);
    assert.equal((await link(setup({ id: "" }).messages)).status, 401);
    assert.equal(gateway.getChatFileUrl.mock.callCount(), 1);
  });

  it("opens a direct message's file only for its two people, not for staff", async () => {
    const conversation = conv("privateMessage", "p1");
    for (const personId of ["p1", "p2"]) assert.ok((await link(setup({ conversation, personId }).messages)).url);
    assert.equal((await link(setup({ conversation, personId: "p3", access: ["contentEdit"] }).messages)).status, 401);
  });

  it("404s for a file that is gone", async () => {
    gateway.loadChatFile.mock.mockImplementationOnce(async () => null);
    assert.equal((await link(setup().messages)).status, 404);
    gateway.getChatFileUrl.mock.mockImplementationOnce(async () => null);
    assert.equal((await link(setup().messages)).status, 404);
  });
});

describe("chat attachment removal", () => {
  const message: Message = { id: "m1", churchId: "c1", conversationId: "grp1", personId: "p2", content: `See this\n\n${LINK}` };

  it("deleting a message removes the files it names, as uploaded by its author", async () => {
    await setup({ message, leaderGroupIds: ["g1"] }).messages.delete("m1", request(null), res);
    assert.deepEqual(gateway.deleteChatFiles.mock.calls[0].arguments, ["c1", "grp1", ["f1"], "p2"]);
  });

  it("leaves files alone when the message names none, has no author, or may not be deleted", async () => {
    await setup({ message: { ...message, personId: "p1", content: "hi" } }).messages.delete("m1", request(null), res);
    await setup({ message: { ...message, personId: undefined }, access: ["contentEdit"] }).messages.delete("m1", request(null), res);
    await setup({ message }).messages.delete("m1", request(null), res);
    assert.equal(gateway.deleteChatFiles.mock.callCount(), 0);
  });

  it("an edit that drops the link removes the file, and one that keeps it does not", async () => {
    const own = { ...message, personId: "p1" };
    await setup({ message: own }).messages.save(request([{ id: "m1", conversationId: "grp1", content: `Changed ${LINK}` }]), res);
    assert.equal(gateway.deleteChatFiles.mock.callCount(), 0);
    await setup({ message: own }).messages.save(request([{ id: "m1", conversationId: "grp1", content: "Changed" }]), res);
    assert.deepEqual(gateway.deleteChatFiles.mock.calls[0].arguments, ["c1", "grp1", ["f1"], "p1"]);
  });

  it("deleting a conversation removes all its files", async () => {
    const { conversations, repos } = setup({ access: ["contentEdit"] });
    await conversations.delete("c1", "grp1", request(null), res);
    assert.deepEqual(gateway.deleteChatFiles.mock.calls[0].arguments, ["c1", "grp1"]);
    assert.equal(repos.conversation.delete.mock.callCount(), 1);
  });
});
