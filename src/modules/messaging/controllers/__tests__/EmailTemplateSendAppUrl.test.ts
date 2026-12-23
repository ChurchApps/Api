import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type express from "express";
import { fakeSendRepos } from "./fakeSendRepos.js";

const mockEnv: { supportEmail: string; b1AdminRoot: string; b1AppRoot: string; jwtSecret: string } = { supportEmail: "support@test.org", b1AdminRoot: "", b1AppRoot: "", jwtSecret: "s" };
let store = fakeSendRepos();
const sendMock = mock.fn(async (..._args: unknown[]): Promise<void> => undefined);
mock.module("../MessagingBaseController.js", { exports: { MessagingBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../../../shared/helpers/Permissions.js", { exports: { Permissions: { groupMembers: { edit: "groupMembersEdit" }, tasks: { admin: "tasksAdmin" } } } });
mock.module("../../../../shared/helpers/Environment.js", { exports: { Environment: mockEnv } });
mock.module("../../../../shared/helpers/ChurchEmailLimiter.js", {
  exports: {
    ChurchEmailLimiter: {
      status: mock.fn(async () => ({ approved: true, paused: false, remaining: 100 })),
      reserve: mock.fn(async (_c: string, _t: string, rows: { personId: string; contentId: string }[]) => store.addLogs(rows.map((r) => ({ ...r, success: null }))).map((r) => r.id)),
      settle: (_c: string, id: string, success: boolean) => store.settle(id, success)
    }
  }
});
mock.module("../../../../shared/helpers/TransactionalEmailHelper.js", { exports: { TransactionalEmailHelper: { fromAddress: mock.fn(() => "Grace <noreply@test.org>"), sendTransactional: sendMock } } });
mock.module("../../../../shared/infrastructure/RepoManager.js", { exports: { RepoManager: { getRepos: mock.fn(async () => ({ church: { load: async () => ({ name: "Grace", subDomain: "grace" }) }, person: { loadByIds: async () => [] as unknown[] } })) } } });

const { EmailTemplateController } = await import("../EmailTemplateController.js");

function makeController() {
  store = fakeSendRepos();
  const controller = new EmailTemplateController();
  const au = { churchId: "c1", email: "admin@test.org", checkAccess: () => true };
  Object.assign(controller, {
    repos: store.repos,
    actionWrapper: (_req: express.Request, _res: express.Response, action: (a: typeof au) => unknown) => action(au),
    getGroupMemberEmailDetails: mock.fn(async () => [{ personId: "p1", firstName: "Donald", lastName: "Clark", displayName: "Donald Clark", email: "donald@test.org" }])
  });
  return controller;
}

async function sendAndGetAppUrl() {
  const req = { body: { subject: "Hello", htmlContent: "<p>Hi</p>", groupId: "g1" } } as express.Request;
  await makeController().send(req, {} as express.Response);
  assert.equal(sendMock.mock.callCount(), 1);
  return sendMock.mock.calls[0].arguments[3];
}

// #1689: the group email header links to the church's member site (B1APP_ROOT), not a hard-coded b1.church.
describe("EmailTemplateController.send header link", () => {
  beforeEach(() => sendMock.mock.resetCalls());

  it("uses a self-hosted B1APP_ROOT", async () => {
    mockEnv.b1AppRoot = "https://app.example.org";
    assert.equal(await sendAndGetAppUrl(), "https://app.example.org");
  });

  it("fills the subdomain into a hosted B1APP_ROOT template", async () => {
    mockEnv.b1AppRoot = "https://{subdomain}.b1.church";
    assert.equal(await sendAndGetAppUrl(), "https://grace.b1.church");
  });
});
