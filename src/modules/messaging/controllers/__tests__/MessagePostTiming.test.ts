import "reflect-metadata";

// Same harness as MessageParticipation.test.ts: only infrastructure is stubbed, so the real save/send paths run.
jest.mock("../../../../shared/infrastructure/index", () => ({ BaseController: class { constructor(_module?: string) {} } }));
jest.mock("../../repositories/index", () => ({ Repos: class {} }));
jest.mock("@churchapps/apihelper", () => ({ ArrayHelper: { getOne: jest.fn() }, EncryptionHelper: { decrypt: jest.fn() } }));
jest.mock("../../helpers/DeliveryHelper", () => ({ DeliveryHelper: { sendConversationMessages: jest.fn(), sendAttendance: jest.fn(), sendBlockedIps: jest.fn() } }));
jest.mock("../../helpers/NotificationHelper", () => ({ NotificationHelper: { checkShouldNotify: jest.fn() } }));
jest.mock("../../../../shared/helpers/Permissions", () => ({ Permissions: { content: { edit: "contentEdit" }, chat: { host: "chatHost" } } }));

import express from "express";
import { MessageController } from "../MessageController.js";
import { DeliveryHelper } from "../../helpers/DeliveryHelper.js";
import { Conversation, Message } from "../../models/index.js";

const sendMock = DeliveryHelper.sendConversationMessages as jest.Mock;
// The timer reads Date.now(); a stubbed clock that only moves inside the step under test makes every logged duration exact.
let now = 0;
const advance = (ms: number) => { now += ms; };

const liveConv: Conversation = { id: "CONV0000042", churchId: "CHU0000042", contentType: "streamingLive", contentId: "SVC0000042", allowAnonymousPosts: true, visibility: "public", postCount: 5120 };

function makeController(statsMs: number) {
  const repos = {
    conversation: {
      loadById: jest.fn(async () => liveConv),
      convertToModel: (c: Conversation) => c,
      updateStats: jest.fn(async () => { advance(statsMs); })
    },
    message: {
      save: jest.fn(async (m: Message) => ({ ...m, id: "MSG0000042" })),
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
let logSpy: jest.SpyInstance;
const slowLines = () => logSpy.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith("SLOW_MESSAGE"));

beforeEach(() => {
  process.env.SLOW_REQUEST_MS = "50";
  now = 1_000_000;
  jest.spyOn(Date, "now").mockImplementation(() => now);
  sendMock.mockReset();
  sendMock.mockResolvedValue(37);
  logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
  jest.spyOn(console, "debug").mockImplementation(() => undefined);
});

afterEach(() => {
  delete process.env.SLOW_REQUEST_MS;
  jest.restoreAllMocks();
});

describe("SLOW_MESSAGE timing line", () => {
  it("names the slow step, the conversation size and the audience on a slow member post", async () => {
    const { controller } = makeController(80);
    const result = (await controller.save({ body: body() } as express.Request<{}, {}, Message[]>, emptyRes)) as Message[];
    expect(result).toEqual([expect.objectContaining({ id: "MSG0000042", content: "secret words", personId: "PER0000042" })]);
    const lines = slowLines();
    expect(lines).toHaveLength(1);
    expect(lines[0].startsWith("SLOW_MESSAGE /messaging/messages 80ms messages=1 posts=5120 connections=37 roomConnections=37 ")).toBe(true);
    const tokens = lines[0].split(" ");
    expect(tokens).toContain("stats=1x/80ms");
    expect(tokens).toContain("save=1x/0ms");
    expect(tokens).toContain("delivery=1x/0ms");
  });

  it("logs the anonymous send route the same way", async () => {
    const { controller } = makeController(80);
    await controller.send({ body: body() } as express.Request<{}, {}, Message[]>, emptyRes);
    const lines = slowLines();
    expect(lines).toHaveLength(1);
    expect(lines[0].startsWith("SLOW_MESSAGE /messaging/messages/send 80ms messages=1 posts=5120 connections=37 ")).toBe(true);
    expect(lines[0].split(" ")).toContain("stats=1x/80ms");
  });

  it("logs nothing for a fast post", async () => {
    const { controller } = makeController(10);
    await controller.save({ body: body() } as express.Request<{}, {}, Message[]>, emptyRes);
    expect(slowLines()).toHaveLength(0);
  });

  it("never logs an id, a name or the message text", async () => {
    const { controller } = makeController(80);
    await controller.save({ body: body() } as express.Request<{}, {}, Message[]>, emptyRes);
    await controller.send({ body: body() } as express.Request<{}, {}, Message[]>, emptyRes);
    const text = slowLines().join("\n");
    expect(text).not.toMatch(/0000042|Pat|Example|secret/);
  });

  it("still logs when the post is refused part-way", async () => {
    const { controller, repos } = makeController(0);
    repos.conversation.loadById.mockImplementation(async () => {
      advance(80);
      return { ...liveConv, allowAnonymousPosts: false };
    });
    const result = (await controller.send({ body: body() } as express.Request<{}, {}, Message[]>, emptyRes)) as { status: number };
    expect(result.status).toBe(401);
    const lines = slowLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toBe("SLOW_MESSAGE /messaging/messages/send 80ms messages=1 conv=1x/80ms");
  });
});
