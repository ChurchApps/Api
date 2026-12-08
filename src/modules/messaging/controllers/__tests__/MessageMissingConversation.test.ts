import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";
import type { Message } from "../../models/index.js";

// Production 500s (fix-log-errors 2026-10-10): a client still polling a deleted conversation hit
// ConversationRepo.rowToModel with a null row. The real convertToModel runs here.
mock.module("../../../../shared/infrastructure/index.js", { exports: { BaseController: class { constructor(_module?: string) {} } } });
mock.module("../../repositories/index.js", { exports: { Repos: class {} } });
mock.module("../../db/index.js", { exports: { getDb: mock.fn() } });
mock.module("@churchapps/apihelper", { exports: { ArrayHelper: { getOne: mock.fn() }, UniqueIdHelper: { shortId: () => "id1" } } });
mock.module("../../helpers/DeliveryHelper.js", { exports: { DeliveryHelper: { sendConversationMessages: mock.fn() } } });
mock.module("../../helpers/NotificationHelper.js", { exports: { NotificationHelper: { checkShouldNotify: mock.fn() } } });
mock.module("../../../../shared/helpers/Permissions.js", { exports: { Permissions: { content: { edit: "contentEdit" }, chat: { host: "chatHost" }, people: { edit: "peopleEdit", viewConfidentialNotes: "peopleViewConfidentialNotes" } } } });
mock.module("../../../../shared/modules/MembershipModuleGateway.js", { exports: { getMembershipModuleGateway: () => ({ loadChurch: mock.fn(async () => ({ id: "c1" })) }) } });

const { MessageController } = await import("../MessageController.js");
const { ConversationRepo } = await import("../../repositories/ConversationRepo.js");

const au = { id: "u1", churchId: "c1", personId: "p1", groupIds: [] as string[], leaderGroupIds: [] as string[], checkAccess: () => false };

function makeController() {
  const conversationRepo = new ConversationRepo();
  mock.method(conversationRepo, "loadById", async () => null);
  const message = { loadForConversation: mock.fn(async () => [] as Message[]), save: mock.fn(), convertAllToModel: (r: Message[]) => r };
  const controller = new MessageController();
  Object.assign(controller, {
    repos: { conversation: conversationRepo, message },
    actionWrapper: (_req: express.Request, _res: express.Response, action: (a: typeof au) => unknown) => action(au),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return { controller, message };
}

describe("ConversationRepo.convertToModel", () => {
  it("returns null for a missing row", () => {
    assert.equal(new ConversationRepo().convertToModel(null), null);
  });
});

describe("MessageController on a conversation that no longer exists", () => {
  it("401s loading its messages, like catchup", async () => {
    const { controller, message } = makeController();
    const result = await controller.loadByConversation("gone1", {} as express.Request<{}, {}, []>, {} as express.Response);
    assert.deepEqual(result, { obj: [], status: 401 });
    assert.equal(message.loadForConversation.mock.callCount(), 0);
  });

  it("401s posting to it and saves nothing", async () => {
    const { controller, message } = makeController();
    const result = (await controller.save({ body: [{ conversationId: "gone1", content: "hi" }] } as express.Request<{}, {}, Message[]>, {} as express.Response)) as { status: number };
    assert.equal(result.status, 401);
    assert.equal(message.save.mock.callCount(), 0);
  });
});
