import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type express from "express";
import { assertObjectContains } from "../../../../__tests__/assertHelpers.js";

const reserve = mock.fn(async (_c: string, _t: string, recipients: { address: string }[]) => recipients.map((_r, i: number) => "r" + i));
mock.module("../MessagingBaseController.js", { exports: { MessagingBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../../../shared/helpers/Permissions.js", { exports: { Permissions: { groupMembers: { edit: "groupMembersEdit" } } } });
mock.module("../../../../shared/helpers/Environment.js", { exports: { Environment: { supportEmail: "support@test.org", b1AdminRoot: "" } } });
mock.module("../../../../shared/helpers/ChurchEmailLimiter.js", {
  exports: {
    ChurchEmailLimiter: {
      status: mock.fn(async () => ({ approved: true, paused: false, remaining: 100 })),
      reserve,
      settle: mock.fn(async () => undefined)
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

function makeController(logo = "https://cdn.x.org/logo.png") {
  getRepos.mock.mockImplementation(async () => ({
    church: { load: mock.fn(async () => ({ id: "c1", name: "Grace" })) },
    setting: { loadMulipleChurches: mock.fn(async () => [{ value: logo }]) },
    person: { loadByIds: mock.fn(async () => people) }
  }));
  const controller = new EmailTemplateController();
  const au = { churchId: "c1", personId: "sender", email: "pastor@x.org", firstName: "Pat", lastName: "Smith", checkAccess: (p: string) => p === "groupMembersEdit" };
  Object.assign(controller, { actionWrapper: (_req: express.Request, _res: express.Response, action: (user: typeof au) => unknown) => action(au) });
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
    assert.deepEqual(sendTransactional.mock.calls[0].arguments, [
      '"Grace" <support@test.org>', "donald@x.org", "Grace", "", "Hi Donald", "<p>Hello</p>", "ChurchEmailTemplate.html", "pastor@x.org", "https://cdn.x.org/logo.png"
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
    assert.equal(sendTransactional.mock.calls[0].arguments[5], "<p>Hello &lt;b&gt;Donald&lt;/b&gt;</p>");
    assert.equal(sendTransactional.mock.calls[1].arguments[5], "<p>Hello Pat</p>");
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
    assert.deepEqual(result, { totalMembers: 2, eligibleCount: 1, noEmailCount: 1 });
  });
});
