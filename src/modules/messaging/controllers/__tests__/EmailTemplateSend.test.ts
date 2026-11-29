import "reflect-metadata";
jest.mock("../MessagingBaseController", () => ({ MessagingBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } }));
jest.mock("../../../../shared/helpers/Permissions", () => ({ Permissions: { groupMembers: { edit: "groupMembersEdit" } } }));
jest.mock("../../../../shared/helpers/Environment", () => ({ Environment: { supportEmail: "support@test.org", b1AdminRoot: "" } }));
jest.mock("../../../../shared/helpers/ChurchEmailLimiter", () => ({
  ChurchEmailLimiter: {
    status: jest.fn(async () => ({ approved: true, paused: false, remaining: 100 })),
    reserve: jest.fn(async (_c: string, _t: string, recipients: { address: string }[]) => recipients.map((_r, i: number) => "r" + i)),
    settle: jest.fn(async () => undefined)
  }
}));
const sendTransactional = jest.fn(async (..._args: unknown[]) => undefined);
jest.mock("../../../../shared/helpers/TransactionalEmailHelper", () => ({
  TransactionalEmailHelper: {
    sendTransactional: (...args: unknown[]) => sendTransactional(...args),
    fromAddress: (name: string) => `"${name}" <support@test.org>`,
    logoUrl: (v?: string) => (v && v.startsWith("https://") ? v : undefined)
  }
}));
jest.mock("../../../../shared/infrastructure/RepoManager", () => ({ RepoManager: { getRepos: jest.fn() } }));

import type express from "express";
import { EmailTemplateController } from "../EmailTemplateController.js";
import { RepoManager } from "../../../../shared/infrastructure/RepoManager.js";
import { ChurchEmailLimiter } from "../../../../shared/helpers/ChurchEmailLimiter.js";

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
  (RepoManager.getRepos as jest.Mock).mockResolvedValue({
    church: { load: jest.fn(async () => ({ id: "c1", name: "Grace" })) },
    setting: { loadMulipleChurches: jest.fn(async () => [{ value: logo }]) },
    person: { loadByIds: jest.fn(async () => people) }
  });
  const controller = new EmailTemplateController();
  const au = { churchId: "c1", personId: "sender", email: "pastor@x.org", firstName: "Pat", lastName: "Smith", checkAccess: (p: string) => p === "groupMembersEdit" };
  Object.assign(controller, { actionWrapper: (_req: express.Request, _res: express.Response, action: (user: typeof au) => unknown) => action(au) });
  return controller;
}

beforeEach(() => {
  sendTransactional.mockClear();
  (ChurchEmailLimiter.reserve as jest.Mock).mockClear();
});

describe("EmailTemplateController.send", () => {
  it("puts the church logo on each email", async () => {
    await makeController().send(sendReq({ subject: "Hi {{firstName}}", htmlContent: "<p>Hello</p>", personIds: ["p1", "p2"] }), res);
    expect(sendTransactional).toHaveBeenCalledTimes(1);
    expect(sendTransactional.mock.calls[0]).toEqual([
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
    expect(sendTransactional.mock.calls[0][4]).toBe("Hi <b>Donald</b>");
    expect(sendTransactional.mock.calls[0][5]).toBe("<p>Hello &lt;b&gt;Donald&lt;/b&gt;</p>");
    expect(sendTransactional.mock.calls[1][5]).toBe("<p>Hello Pat</p>");
  });

  it("leaves the logo off when the stored one isn't https", async () => {
    await makeController("http://x.org/logo.png").send(sendReq({ subject: "Hi", htmlContent: "<p>Hello</p>", personIds: ["p1"] }), res);
    expect(sendTransactional.mock.calls[0][8]).toBeUndefined();
  });

  it("sends the sender a copy with their own merge fields when asked", async () => {
    const result = (await makeController().send(sendReq({ subject: "Hi {{firstName}}", htmlContent: "<p>Hello</p>", personIds: ["p1"], sendCopy: true }), res)) as SendResult;
    expect(sendTransactional).toHaveBeenCalledTimes(2);
    const copy = sendTransactional.mock.calls[1];
    expect(copy[1]).toBe("pastor@x.org");
    expect(copy[4]).toBe("Hi Pat");
    expect(ChurchEmailLimiter.reserve).toHaveBeenLastCalledWith("c1", "email", [{ address: "pastor@x.org", personId: "sender" }]);
    expect(result).toMatchObject({ recipientCount: 1, successCount: 1, copySent: true });
  });

  it("previews how many of the selected people have an email", async () => {
    const result = await makeController().previewPeople(previewReq({ personIds: ["p1", "p2"] }), res);
    expect(result).toEqual({ totalMembers: 2, eligibleCount: 1, noEmailCount: 1 });
  });
});
