import "reflect-metadata";
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import type { Mock } from "node:test";
import type express from "express";
import type { Conversation, Message } from "../../models/index.js";
import { assertObjectContains } from "../../../../__tests__/assertHelpers.js";

// Same harness as MessageParticipation.test.ts: only infrastructure is stubbed, so the real save/send paths run.
// The DeliveryHelper object is shared with the controller; beforeEach puts a fresh sendConversationMessages mock on it (jest mockReset).
const DeliveryHelper = { sendConversationMessages: mock.fn(async (..._args: unknown[]): Promise<unknown> => undefined), sendAttendance: mock.fn(), sendBlockedIps: mock.fn() };
mock.module("../../../../shared/infrastructure/index.js", { exports: { BaseController: class { constructor(_module?: string) {} } } });
mock.module("../../repositories/index.js", { exports: { Repos: class {} } });
mock.module("@churchapps/apihelper", { exports: { ArrayHelper: { getOne: mock.fn() }, EncryptionHelper: { decrypt: mock.fn() } } });
mock.module("../../helpers/DeliveryHelper.js", { exports: { DeliveryHelper } });
mock.module("../../helpers/NotificationHelper.js", { exports: { NotificationHelper: { checkShouldNotify: mock.fn() } } });
mock.module("../../../../shared/helpers/Permissions.js", { exports: { Permissions: { content: { edit: "contentEdit" }, chat: { host: "chatHost" } } } });

const { MessageController } = await import("../MessageController.js");

// The timer reads Date.now(); a stubbed clock that only moves inside the step under test makes every logged duration exact.
let now = 0;
const advance = (ms: number) => { now += ms; };

const liveConv: Conversation = { id: "CONV0000042", churchId: "CHU0000042", contentType: "streamingLive", contentId: "SVC0000042", allowAnonymousPosts: true, visibility: "public", postCount: 5120 };

function makeController(statsMs: number) {
  const repos = {
    conversation: {
      loadById: mock.fn(async (): Promise<Conversation> => liveConv),
      convertToModel: (c: Conversation) => c,
      updateStats: mock.fn(async () => { advance(statsMs); })
    },
    message: {
      save: mock.fn(async (m: Message) => ({ ...m, id: "MSG0000042" })),
      convertAllToModel: (rows: Message[]) => rows
    }
  };
  const au = { id: "USR0000042", churchId: "CHU0000042", personId: "PER0000042", firstName: "Pat", lastName: "Example", groupIds: [] as string[], leaderGroupIds: [] as string[], checkAccess: () => false };
  const controller = new MessageController();
  Object.assign(controller, {
    repos,
    actionWrapper: (_req: express.Request, _res: express.Response, action: (a: typeof au) => unknown) => action(au),
    actionWrapperAnon: (_req: express.Request, _res: express.Response, action: () => unknown) => action(),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return { controller, repos };
}

const body = (): Message[] => [{ churchId: "CHU0000042", conversationId: "CONV0000042", content: "secret words" }];
const emptyRes = {} as express.Response;
let logSpy: Mock<typeof console.log>;
let spies: { mock: { restore(): void } }[] = [];
const slowLines = () => logSpy.mock.calls.map((c) => String(c.arguments[0])).filter((l) => l.startsWith("SLOW_MESSAGE"));

beforeEach(() => {
  process.env.SLOW_REQUEST_MS = "50";
  now = 1_000_000;
  spies = [mock.method(Date, "now", () => now)];
  DeliveryHelper.sendConversationMessages = mock.fn(async () => 37);
  logSpy = mock.method(console, "log", () => undefined);
  spies.push(logSpy, mock.method(console, "debug", () => undefined));
});

afterEach(() => {
  delete process.env.SLOW_REQUEST_MS;
  // jest.restoreAllMocks(): restore the spies only; mock.restoreAll() would also undo the mock.module registrations.
  for (const s of spies) s.mock.restore();
});

describe("SLOW_MESSAGE timing line", () => {
  it("names the slow step, the conversation size and the audience on a slow member post", async () => {
    const { controller } = makeController(80);
    const result = (await controller.save({ body: body() } as express.Request<{}, {}, Message[]>, emptyRes)) as Message[];
    assert.equal(result.length, 1);
    assertObjectContains(result[0], { id: "MSG0000042", content: "secret words", personId: "PER0000042" });
    const lines = slowLines();
    assert.equal(lines.length, 1);
    assert.equal(lines[0].startsWith("SLOW_MESSAGE /messaging/messages 80ms messages=1 posts=5120 connections=37 roomConnections=37 "), true);
    const tokens = lines[0].split(" ");
    assert.ok(tokens.includes("stats=1x/80ms"));
    assert.ok(tokens.includes("save=1x/0ms"));
    assert.ok(tokens.includes("delivery=1x/0ms"));
  });

  it("logs the anonymous send route the same way", async () => {
    const { controller } = makeController(80);
    await controller.send({ body: body() } as express.Request<{}, {}, Message[]>, emptyRes);
    const lines = slowLines();
    assert.equal(lines.length, 1);
    assert.equal(lines[0].startsWith("SLOW_MESSAGE /messaging/messages/send 80ms messages=1 posts=5120 connections=37 "), true);
    assert.ok(lines[0].split(" ").includes("stats=1x/80ms"));
  });

  it("logs nothing for a fast post", async () => {
    const { controller } = makeController(10);
    await controller.save({ body: body() } as express.Request<{}, {}, Message[]>, emptyRes);
    assert.equal(slowLines().length, 0);
  });

  it("never logs an id, a name or the message text", async () => {
    const { controller } = makeController(80);
    await controller.save({ body: body() } as express.Request<{}, {}, Message[]>, emptyRes);
    await controller.send({ body: body() } as express.Request<{}, {}, Message[]>, emptyRes);
    const text = slowLines().join("\n");
    assert.doesNotMatch(text, /0000042|Pat|Example|secret/);
  });

  it("still logs when the post is refused part-way", async () => {
    const { controller, repos } = makeController(0);
    repos.conversation.loadById.mock.mockImplementation(async () => {
      advance(80);
      return { ...liveConv, allowAnonymousPosts: false };
    });
    const result = (await controller.send({ body: body() } as express.Request<{}, {}, Message[]>, emptyRes)) as { status: number };
    assert.equal(result.status, 401);
    const lines = slowLines();
    assert.equal(lines.length, 1);
    assert.equal(lines[0], "SLOW_MESSAGE /messaging/messages/send 80ms messages=1 conv=1x/80ms");
  });
});
