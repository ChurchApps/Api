import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type express from "express";
import type { AuthenticatedUser } from "@churchapps/apihelper";
import type { DeliveryLog } from "../../models/index.js";
import { assertCalledWithMatching } from "../../../../__tests__/assertHelpers.js";

const sendMock = mock.fn(async (..._args: unknown[]): Promise<void> => undefined);
const getRepos = mock.fn(async (): Promise<unknown> => undefined);
mock.module("../MessagingBaseController.js", { exports: { MessagingBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../../../shared/helpers/Permissions.js", { exports: { Permissions: { groupMembers: { edit: "groupMembersEdit" } } } });
mock.module("../../../../shared/helpers/Environment.js", { exports: { Environment: { supportEmail: "support@test.org", b1AdminRoot: "" } } });
mock.module("../../../../shared/helpers/ChurchEmailLimiter.js", { exports: { ChurchEmailLimiter: { status: mock.fn(async () => ({ approved: false })) } } });
mock.module("../../../../shared/helpers/TransactionalEmailHelper.js", { exports: { TransactionalEmailHelper: { sendTransactional: sendMock } } });
mock.module("../../../../shared/infrastructure/RepoManager.js", { exports: { RepoManager: { getRepos } } });

const { EmailTemplateController } = await import("../EmailTemplateController.js");

function makeController(au: Partial<AuthenticatedUser>) {
  const repos = {
    deliveryLog: {
      countByMethodSince: mock.fn(async () => 0),
      save: mock.fn(async (d: DeliveryLog) => d)
    }
  };
  const userLoad = mock.fn(async () => ({ id: "u1", firstName: "Donald", lastName: "Clark", email: "donald@test.org" }));
  getRepos.mock.mockImplementation(async () => ({
    church: { loadById: mock.fn(async () => ({ id: "c1", name: "Grace Community" })) },
    user: { load: userLoad }
  }));
  const controller = new EmailTemplateController();
  Object.assign(controller, {
    repos,
    actionWrapper: (_req: express.Request, _res: express.Response, action: (a: AuthenticatedUser) => unknown) => action({ churchId: "c1", checkAccess: () => true, ...au } as AuthenticatedUser)
  });
  return { controller, repos, userLoad };
}

beforeEach(() => sendMock.mock.resetCalls());

describe("EmailTemplateController.requestApproval requester", () => {
  it("fills in the requester from the user record when the request uses an API key", async () => {
    const { controller, repos } = makeController({ id: "u1", personId: "p1", email: "", firstName: "", lastName: "", jwt: "" });
    await controller.requestApproval({} as express.Request, {} as express.Response);
    const body = sendMock.mock.calls[0].arguments[5] as string;
    assert.ok(body.includes("Requested by Donald Clark &lt;donald@test.org&gt;"));
    assert.ok(body.includes("via API key"));
    assertCalledWithMatching(repos.deliveryLog.save, { deliveryAddress: "donald@test.org" });
  });

  it("uses the logged-in user's details without a lookup for a JWT request", async () => {
    const { controller, userLoad } = makeController({ id: "u2", email: "jane@test.org", firstName: "Jane", lastName: "Doe", jwt: "abc" });
    await controller.requestApproval({} as express.Request, {} as express.Response);
    const body = sendMock.mock.calls[0].arguments[5] as string;
    assert.ok(body.includes("Requested by Jane Doe &lt;jane@test.org&gt;."));
    assert.ok(!body.includes("via API key"));
    assert.equal(userLoad.mock.callCount(), 0);
  });
});

describe("EmailTemplateController.save body shape", () => {
  // Prod 2026-12-11: POST /messaging/emailTemplates with a single object answered 500 (req.body.map is not a function).
  it("answers 400 when the body is not an array", async () => {
    const { controller } = makeController({});
    const result = (await controller.save({ body: { name: "Welcome", subject: "Hi", htmlContent: "<p>x</p>" } } as unknown as express.Request, {} as express.Response)) as { status: number };
    assert.equal(result.status, 400);
  });
});
