import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";

mock.module("../MessagingBaseController.js", { exports: { MessagingBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../../../shared/helpers/Permissions.js", { exports: { Permissions: { groupMembers: { edit: "groupMembersEdit" }, tasks: { admin: "tasksAdmin" } } } });
mock.module("../../../../shared/helpers/Environment.js", { exports: { Environment: { supportEmail: "support@test.org", b1AdminRoot: "" } } });
mock.module("../../../../shared/helpers/ChurchEmailLimiter.js", { exports: { ChurchEmailLimiter: { status: mock.fn(async () => ({ approved: false, paused: false, remaining: 0 })) } } });
mock.module("../../../../shared/helpers/TransactionalEmailHelper.js", { exports: { TransactionalEmailHelper: { sendTransactional: mock.fn(async (): Promise<void> => undefined) } } });
mock.module("../../../../shared/infrastructure/RepoManager.js", { exports: { RepoManager: { getRepos: mock.fn() } } });

const { EmailTemplateController } = await import("../EmailTemplateController.js");

type SendStatusResult = { approved?: boolean; obj?: unknown; status?: number };

function makeController(granted: string[]) {
  const controller = new EmailTemplateController();
  const au = { churchId: "c1", checkAccess: (p: string) => granted.includes(p) };
  Object.assign(controller, {
    repos: { deliveryLog: { countByMethodSince: mock.fn(async () => 0) } },
    actionWrapper: (_req: express.Request, _res: express.Response, action: (a: typeof au) => unknown) => action(au)
  });
  return controller;
}

// #1338: workflow managers (tasks admin) need the send status to warn that a Send Email action won't go out.
describe("EmailTemplateController.sendStatus access", () => {
  it("answers a tasks admin without group member edit", async () => {
    const result = await makeController(["tasksAdmin"]).sendStatus({} as express.Request, {} as express.Response);
    assert.deepEqual(result, { approved: false, paused: false, remaining: 0, requested: false });
  });

  it("answers a group member editor", async () => {
    const result = (await makeController(["groupMembersEdit"]).sendStatus({} as express.Request, {} as express.Response)) as SendStatusResult;
    assert.equal(result.approved, false);
  });

  it("refuses a user with neither permission", async () => {
    const result = await makeController([]).sendStatus({} as express.Request, {} as express.Response);
    assert.deepEqual(result, { obj: {}, status: 401 });
  });
});
