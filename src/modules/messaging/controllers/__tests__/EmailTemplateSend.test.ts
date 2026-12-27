import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type express from "express";
import { assertObjectContains } from "../../../../__tests__/assertHelpers.js";
import { fakeSendRepos } from "./fakeSendRepos.js";

type Recipient = { address: string; personId?: string; contentId?: string };
let store = fakeSendRepos();
const reserve = mock.fn(async (churchId: string, contentType: string, recipients: Recipient[], waiting?: boolean) =>
  store.addLogs(recipients.map((r) => ({ churchId, contentType, contentId: r.contentId, personId: r.personId, deliveryAddress: r.address, success: waiting ? null : true }))).map((r) => r.id));
mock.module("../MessagingBaseController.js", { exports: { MessagingBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../../../shared/helpers/Permissions.js", { exports: { Permissions: { groupMembers: { edit: "groupMembersEdit" } } } });
mock.module("../../../../shared/helpers/Environment.js", { exports: { Environment: { supportEmail: "support@test.org", b1AdminRoot: "", jwtSecret: "s", messagingApi: "https://api.test/messaging" } } });
mock.module("../../../../shared/helpers/ChurchEmailLimiter.js", {
  exports: {
    ChurchEmailLimiter: {
      status: mock.fn(async () => ({ approved: true, paused: false, remaining: 100 })),
      reserve,
      settle: (_c: string, id: string, success: boolean, error?: string) => store.settle(id, success, error)
    }
  }
});
const sendTransactional = mock.fn(async (..._args: unknown[]) => undefined);
mock.module("../../../../shared/helpers/TransactionalEmailHelper.js", {
  exports: {
    TransactionalEmailHelper: {
      sendTransactional: (...args: unknown[]) => sendTransactional(...args),
      fromAddress: (name: string) => `"${name}" <support@test.org>`,
      logoUrl: (v?: string) => (v && v.startsWith("https://") ? v : undefined)
    }
  }
});
const getRepos = mock.fn(async (): Promise<unknown> => undefined);
mock.module("../../../../shared/infrastructure/RepoManager.js", { exports: { RepoManager: { getRepos } } });

const { EmailTemplateController } = await import("../EmailTemplateController.js");

type SendBody = { subject: string; htmlContent: string; groupId?: string; personIds?: string[]; sendCopy?: boolean };
type SendResult = { recipientCount?: number; successCount?: number; copySent?: boolean; status?: number };
const res = {} as express.Response;
const sendReq = (body: SendBody) => ({ body }) as express.Request<{}, {}, SendBody>;
const previewReq = (body: { personIds?: string[] }) => ({ body }) as express.Request<{}, {}, { personIds?: string[] }>;

const people = [
  { id: "p1", firstName: "Donald", lastName: "Clark", displayName: "Donald Clark", email: "donald@x.org" },
  { id: "p2", firstName: "Carol", lastName: "Clark", displayName: "Carol Clark", email: "" }
];

function makeController(logo = "https://cdn.x.org/logo.png", optedOut: string[] = []) {
  store = fakeSendRepos(optedOut);
  getRepos.mock.mockImplementation(async () => ({
    church: { load: mock.fn(async () => ({ id: "c1", name: "Grace" })) },
    setting: { loadMulipleChurches: mock.fn(async () => [{ value: logo }]) },
    person: { loadByIds: mock.fn(async () => people) }
  }));
  const controller = new EmailTemplateController();
  const au = { churchId: "c1", personId: "sender", email: "pastor@x.org", firstName: "Pat", lastName: "Smith", checkAccess: (p: string) => p === "groupMembersEdit" };
  Object.assign(controller, { repos: store.repos, actionWrapper: (_req: express.Request, _res: express.Response, action: (user: typeof au) => unknown) => action(au) });
  return controller;
}

beforeEach(() => {
  sendTransactional.mock.resetCalls();
  reserve.mock.resetCalls();
});

describe("EmailTemplateController.send", () => {
  it("puts the church logo on each email", async () => {
    await makeController().send(sendReq({ subject: "Hi {{firstName}}", htmlContent: "<p>Hello</p>", personIds: ["p1", "p2"] }), res);
    assert.equal(sendTransactional.mock.callCount(), 1);
    const args = sendTransactional.mock.calls[0].arguments;
    assert.deepEqual([...args.slice(0, 5), ...args.slice(6, 9)], [
      '"Grace" <support@test.org>', "donald@x.org", "Grace", "", "Hi Donald", "ChurchEmailTemplate.html", "pastor@x.org", "https://cdn.x.org/logo.png"
    ]);
  });

  it("escapes the person's merge fields in the HTML body, for the recipients and the sender's copy", async () => {
    people[0].firstName = "<b>Donald</b>";
    try {
      await makeController().send(sendReq({ subject: "Hi {{firstName}}", htmlContent: "<p>Hello {{firstName}}</p>", personIds: ["p1"], sendCopy: true }), res);
    } finally {
      people[0].firstName = "Donald";
    }
    assert.equal(sendTransactional.mock.calls[0].arguments[4], "Hi <b>Donald</b>");
    assert.ok(String(sendTransactional.mock.calls[0].arguments[5]).includes("<p>Hello &lt;b&gt;Donald&lt;/b&gt;</p>"));
    assert.ok(String(sendTransactional.mock.calls[1].arguments[5]).includes("<p>Hello Pat</p>"));
  });

  it("leaves the logo off when the stored one isn't https", async () => {
    await makeController("http://x.org/logo.png").send(sendReq({ subject: "Hi", htmlContent: "<p>Hello</p>", personIds: ["p1"] }), res);
    assert.equal(sendTransactional.mock.calls[0].arguments[8], undefined);
  });

  it("sends the sender a copy with their own merge fields when asked", async () => {
    const result = (await makeController().send(sendReq({ subject: "Hi {{firstName}}", htmlContent: "<p>Hello</p>", personIds: ["p1"], sendCopy: true }), res)) as SendResult;
    assert.equal(sendTransactional.mock.callCount(), 2);
    const copy = sendTransactional.mock.calls[1].arguments;
    assert.equal(copy[1], "pastor@x.org");
    assert.equal(copy[4], "Hi Pat");
    assert.deepEqual(reserve.mock.calls.at(-1)?.arguments, ["c1", "email", [{ address: "pastor@x.org", personId: "sender" }]]);
    assertObjectContains(result, { recipientCount: 1, successCount: 1, copySent: true });
  });

  it("previews how many of the selected people have an email", async () => {
    const result = await makeController().previewPeople(previewReq({ personIds: ["p1", "p2"] }), res);
    assert.deepEqual(result, { totalMembers: 2, eligibleCount: 1, optedOutCount: 0, noEmailCount: 1 });
  });

  it("puts a working unsubscribe link in the message and its headers, but not in the sender's copy", async () => {
    await makeController().send(sendReq({ subject: "Hi", htmlContent: "<p>Hello</p>", personIds: ["p1"], sendCopy: true }), res);
    const [toMember, copy] = sendTransactional.mock.calls.map((c) => c.arguments);
    const url = String(toMember[5]).match(/href="([^"]+)"/)[1];
    assert.match(url, /^https:\/\/api\.test\/messaging\/unsubscribe\/c1\/p1\/[\w-]{43}$/);
    assert.deepEqual(toMember[9], { "List-Unsubscribe": `<${url}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" });
    assert.ok(String(copy[5]).includes("<p>Hello</p>"));
    assert.doesNotMatch(String(copy[5]), /unsubscribe/i);
    assert.equal(copy[9], undefined);
  });

  it("skips people who unsubscribed and tells the sender how many", async () => {
    const controller = makeController(undefined, ["p1"]);
    assert.deepEqual(await controller.previewPeople(previewReq({ personIds: ["p1", "p2"] }), res), { totalMembers: 2, eligibleCount: 0, optedOutCount: 1, noEmailCount: 1 });
    const result = (await controller.send(sendReq({ subject: "Hi", htmlContent: "<p>Hello</p>", personIds: ["p1", "p2"] }), res)) as SendResult;
    assert.equal(result.status, 400);
    assert.equal(sendTransactional.mock.callCount(), 0);
  });
});
