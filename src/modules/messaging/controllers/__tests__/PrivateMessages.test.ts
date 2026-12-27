import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type express from "express";
import type { Conversation, Message, PrivateMessage } from "../../models/index.js";
import { assertCalledWith, assertCalledWithMatching } from "../../../../__tests__/assertHelpers.js";

// Infrastructure only is stubbed; the controller under test is the real one.
mock.module("../../../../shared/infrastructure/index.js", { exports: { BaseController: class { constructor(_module?: string) {} } } });
mock.module("../../repositories/index.js", { exports: { Repos: class {} } });
mock.module("@churchapps/apihelper", { exports: { BasePermissions: class {}, ArrayHelper: { getOne: (arr: Record<string, unknown>[], key: string, value: unknown) => (arr || []).find((a) => a[key] === value) || null } } });
mock.module("../../helpers/DeliveryHelper.js", { exports: { DeliveryHelper: { sendConversationMessages: mock.fn() } } });
const notifyUser = mock.fn();
mock.module("../../helpers/NotificationHelper.js", { exports: { NotificationHelper: { notifyUser } } });
const newLoadSetting = () => mock.fn(async (..._args: [string, string]): Promise<string | null> => null);
type GatewayPerson = { id: string; birthDate?: Date; householdRole?: string; disablePrivateMessages?: boolean | number };
const newLoadPerson = () => mock.fn(async (_churchId: string, id: string): Promise<GatewayPerson> => ({ id, birthDate: new Date("1980-01-01") }));
// Recreated in beforeEach (mockResolvedValueOnce results must not leak between tests); the gateway reads the current ones.
let loadSetting = newLoadSetting();
let loadPerson = newLoadPerson();
mock.module("../../../../shared/modules/MembershipModuleGateway.js", { exports: { getMembershipModuleGateway: () => ({ loadSetting: (...args: [string, string]) => loadSetting(...args), loadPerson: (churchId: string, id: string) => loadPerson(churchId, id) }) } });
// The shared barrel drags in Environment (needs apihelper, mocked above); only the age gate is real here (jest.requireActual).
const { MessagingSafetyHelper } = await import("../../../../shared/helpers/MessagingSafetyHelper.js");
mock.module("../../../../shared/helpers/index.js", { exports: { MessagingSafetyHelper } });

const { PrivateMessageController } = await import("../PrivateMessageController.js");

const AU = { id: "u1", churchId: "c1", personId: "pMe", checkAccess: () => false };

interface BuildOpts {
  byPerson?: PrivateMessage[];
  existing?: PrivateMessage | null;
  byId?: PrivateMessage | null;
  byConversation?: PrivateMessage | null;
  messages?: Message[];
  history?: Message[];
  conv?: Conversation | null;
  au?: typeof AU;
}

type SaveReq = express.Request<{}, {}, PrivateMessage[]>;
const getReq = {} as express.Request<{}, {}, []>;
const res = {} as express.Response;

const pmRow = (over: Partial<PrivateMessage> = {}): PrivateMessage => ({
  id: "pm1",
  churchId: "c1",
  fromPersonId: "pOther",
  toPersonId: "pMe",
  conversationId: "cv1",
  notifyPersonId: null,
  conversation: { id: "cv1", churchId: "c1", lastPostId: "m1" },
  ...over
});

function build(opts: BuildOpts = {}) {
  const repos = {
    privateMessage: {
      loadByPersonId: mock.fn(async () => opts.byPerson ?? []),
      loadExisting: mock.fn(async () => opts.existing ?? null),
      loadById: mock.fn(async () => opts.byId ?? null),
      loadByConversationId: mock.fn(async () => opts.byConversation ?? null),
      save: mock.fn(async (pm: PrivateMessage) => ({ ...pm, id: pm.id || "pmNew" })),
      markAllRead: mock.fn(async (): Promise<void> => undefined)
    },
    notification: {
      markPrivateMessageRead: mock.fn(async (): Promise<void> => undefined),
      markPrivateMessagesRead: mock.fn(async (): Promise<void> => undefined)
    },
    message: { loadByIds: mock.fn(async () => opts.messages ?? [{ id: "m1", content: "hello" }]), loadForConversation: mock.fn(async (): Promise<Message[]> => opts.history ?? []) },
    conversation: { loadById: mock.fn(async () => (opts.conv === undefined ? { id: "cvNew", churchId: "c1", contentType: "privateMessage" } : opts.conv)) }
  };
  const controller = new PrivateMessageController();
  Object.assign(controller, {
    repos,
    actionWrapper: (_req: express.Request, _res: express.Response, action: (a: typeof AU) => unknown) => action(opts.au ?? AU),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return { controller, repos };
}

beforeEach(() => {
  notifyUser.mock.resetCalls();
  loadSetting = newLoadSetting();
  loadPerson = newLoadPerson();
});

describe("PrivateMessageController.getAll", () => {
  it("is a pure read — never marks the inbox read", async () => {
    const { controller, repos } = build({ byPerson: [pmRow({ notifyPersonId: "pMe" })] });
    const result = (await controller.getAll(getReq, res)) as PrivateMessage[];
    assert.equal(result[0].notifyPersonId, "pMe");
    assert.deepEqual(result[0].conversation.messages, [{ id: "m1", content: "hello" }]);
    assert.equal(repos.privateMessage.markAllRead.mock.callCount(), 0);
    assert.equal(repos.notification.markPrivateMessagesRead.mock.callCount(), 0);
    assert.equal(repos.privateMessage.save.mock.callCount(), 0);
  });

  it("still returns rows with no last post", async () => {
    const { controller, repos } = build({ byPerson: [pmRow({ conversation: { id: "cv1", lastPostId: null } })] });
    const result = (await controller.getAll(getReq, res)) as PrivateMessage[];
    assert.deepEqual(result[0].conversation.messages, []);
    assert.equal(repos.notification.markPrivateMessagesRead.mock.callCount(), 0);
  });
});

describe("PrivateMessageController.getExisting", () => {
  it("returns {} when there is no thread with that person", async () => {
    const { controller, repos } = build({ existing: null });
    const result = (await controller.getExisting("pOther", getReq, res)) as PrivateMessage;
    assert.deepEqual(result, {});
    assertCalledWith(repos.privateMessage.loadExisting, "c1", "pMe", "pOther");
  });

  it("clears notifyPersonId and retires the shadow row when the caller is the notified party", async () => {
    const { controller, repos } = build({ existing: pmRow({ notifyPersonId: "pMe" }) });
    const result = (await controller.getExisting("pOther", getReq, res)) as PrivateMessage;
    assert.equal(result.notifyPersonId, null);
    assert.equal(result.conversationId, "cv1");
    assertCalledWithMatching(repos.privateMessage.save, { id: "pm1", notifyPersonId: null });
    assertCalledWith(repos.notification.markPrivateMessageRead, "c1", "pMe", "pm1");
  });

  it("leaves another person's unread flag alone", async () => {
    const { controller, repos } = build({ existing: pmRow({ notifyPersonId: "pOther" }) });
    const result = (await controller.getExisting("pOther", getReq, res)) as PrivateMessage;
    assert.equal(result.notifyPersonId, "pOther");
    assert.equal(repos.privateMessage.save.mock.callCount(), 0);
    assert.equal(repos.notification.markPrivateMessageRead.mock.callCount(), 0);
  });
});

describe("PrivateMessageController.save", () => {
  it("returns the existing pair row instead of inserting a duplicate", async () => {
    const existing = pmRow();
    const { controller, repos } = build({ existing });
    const result = (await controller.save({ body: [{ toPersonId: "pOther", conversationId: "cvNew" }] } as SaveReq, res)) as PrivateMessage[];
    assert.deepEqual(result, [existing]);
    assert.equal(repos.privateMessage.save.mock.callCount(), 0);
    assert.equal(notifyUser.mock.callCount(), 0);
  });

  it("creates the row when the pair has none, without a generic notification", async () => {
    const { controller, repos } = build({ existing: null });
    const result = (await controller.save({ body: [{ toPersonId: "pOther", conversationId: "cvNew" }] } as SaveReq, res)) as PrivateMessage[];
    assertCalledWithMatching(repos.privateMessage.save, { churchId: "c1", fromPersonId: "pMe", toPersonId: "pOther", conversationId: "cvNew" });
    assert.equal(result[0].id, "pmNew");
    assert.equal(notifyUser.mock.callCount(), 0);
  });

  it("ignores a client-supplied id and notifyPersonId", async () => {
    const { controller, repos } = build({ existing: null });
    await controller.save({ body: [{ id: "pmVictim", notifyPersonId: "pOther", toPersonId: "pOther", conversationId: "cvNew" }] } as SaveReq, res);
    const saved = repos.privateMessage.save.mock.calls[0].arguments[0];
    assert.notEqual(saved.id, "pmVictim");
    assert.equal(saved.notifyPersonId, undefined);
  });

  it("401s when the conversation is not a private-message thread", async () => {
    const { controller, repos } = build({ existing: null, conv: { id: "cvNote", churchId: "c1", contentType: "person" } });
    const result = await controller.save({ body: [{ toPersonId: "pOther", conversationId: "cvNote" }] } as SaveReq, res);
    assert.deepEqual(result, { obj: {}, status: 401 });
    assert.equal(repos.privateMessage.save.mock.callCount(), 0);
  });

  it("401s when the conversation already belongs to another pair", async () => {
    const { controller, repos } = build({ existing: null, byConversation: pmRow({ conversationId: "cvNew" }) });
    const result = await controller.save({ body: [{ toPersonId: "pOther", conversationId: "cvNew" }] } as SaveReq, res);
    assert.deepEqual(result, { obj: {}, status: 401 });
    assert.equal(repos.privateMessage.save.mock.callCount(), 0);
  });

  it("403s ageRestricted before touching the repo", async () => {
    loadPerson.mock.mockImplementation(async (_churchId: string, id: string) => ({ id, householdRole: "Child" }));
    const { controller, repos } = build({ existing: null });
    const result = await controller.save({ body: [{ toPersonId: "pKid", conversationId: "cvNew" }] } as SaveReq, res);
    assert.deepEqual(result, { obj: { errors: ["ageRestricted"] }, status: 403 });
    assert.equal(repos.privateMessage.loadExisting.mock.callCount(), 0);
    assert.equal(repos.privateMessage.save.mock.callCount(), 0);
  });

  it("403s messagingDisabled when the recipient has private messages turned off", async () => {
    loadPerson.mock.mockImplementation(async (_churchId: string, id: string) => ({ id, birthDate: new Date("1980-01-01"), disablePrivateMessages: id === "pOff" ? 1 : 0 }));
    const { controller, repos } = build({ existing: null });
    const result = await controller.save({ body: [{ toPersonId: "pOff", conversationId: "cvNew" }] } as SaveReq, res);
    assert.deepEqual(result, { obj: { errors: ["messagingDisabled"] }, status: 403 });
    assert.equal(repos.privateMessage.loadExisting.mock.callCount(), 0);
    assert.equal(repos.privateMessage.save.mock.callCount(), 0);
  });

  it("403s messagingDisabled when the sender has private messages turned off", async () => {
    loadPerson.mock.mockImplementation(async (_churchId: string, id: string) => ({ id, birthDate: new Date("1980-01-01"), disablePrivateMessages: id === "pMe" }));
    const { controller, repos } = build({ existing: null });
    const result = await controller.save({ body: [{ toPersonId: "pOther", conversationId: "cvNew" }] } as SaveReq, res);
    assert.deepEqual(result, { obj: { errors: ["messagingDisabled"] }, status: 403 });
    assert.equal(repos.privateMessage.save.mock.callCount(), 0);
  });

  it("still blocks a flagged person when the minimum-age setting is Off", async () => {
    loadSetting.mock.mockImplementationOnce(async () => "0");
    loadPerson.mock.mockImplementation(async (_churchId: string, id: string) => ({ id, birthDate: new Date("1980-01-01"), disablePrivateMessages: id === "pOff" }));
    const { controller, repos } = build({ existing: null });
    const result = await controller.save({ body: [{ toPersonId: "pOff", conversationId: "cvNew" }] } as SaveReq, res);
    assert.deepEqual(result, { obj: { errors: ["messagingDisabled"] }, status: 403 });
    assert.equal(repos.privateMessage.save.mock.callCount(), 0);
  });

  it("lets an unflagged adult pair through when the minimum-age setting is Off", async () => {
    loadSetting.mock.mockImplementationOnce(async () => "0");
    loadPerson.mock.mockImplementation(async (_churchId: string, id: string) => ({ id, birthDate: new Date("1980-01-01"), disablePrivateMessages: 0 }));
    const { controller, repos } = build({ existing: null });
    const result = await controller.save({ body: [{ toPersonId: "pOther", conversationId: "cvNew" }] } as SaveReq, res);
    assert.equal(Array.isArray(result), true);
    assert.ok(repos.privateMessage.save.mock.callCount() > 0);
  });
});

describe("PrivateMessageController.save with a used conversation", () => {
  it("refuses a conversation that already holds messages, as a deleted thread does", async () => {
    const { controller, repos } = build({ history: [{ id: "m9", content: "earlier" }] });
    const result = await controller.save({ body: [{ toPersonId: "pOther", conversationId: "cvOld" }] } as SaveReq, res) as unknown as { status: number };
    assert.equal(result.status, 401);
    assert.equal(repos.privateMessage.save.mock.callCount(), 0);
  });
});
