import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type express from "express";
import { assertCalledWith } from "../../../../__tests__/assertHelpers.js";
import { fakeSendRepos } from "./fakeSendRepos.js";
const axios = { get: mock.fn() };
const getRepos = mock.fn(async (): Promise<unknown> => undefined);
mock.module("../MessagingBaseController.js", { exports: { MessagingBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../../../shared/helpers/Permissions.js", { exports: { Permissions: { texting: { send: "textingSend" } } } });
mock.module("../../../../shared/helpers/Environment.js", { exports: { Environment: { membershipApi: "http://membership" } } });
mock.module("../../../../shared/infrastructure/RepoManager.js", { exports: { RepoManager: { getRepos } } });
mock.module("../../helpers/TextingConfigHelper.js", { exports: { TextingConfigHelper: { load: mock.fn(async () => ({ providerName: "clearstream" })) } } });
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: { shortId: () => "job1" }, EmailHelper: {}, EncryptionHelper: { encrypt: (x: string) => x, decrypt: (x: string) => x } } });
mock.module("axios", { exports: { default: axios } });

// beforeEach puts fresh mocks on these shared objects (jest mockReset).
const provider = { sendBulk: mock.fn(), sendMessage: mock.fn(), addSubscriber: mock.fn(), capabilities: {} };
mock.module("@churchapps/texting", { exports: { getProvider: () => provider } });

const { TextingController } = await import("../TextingController.js");

type SendBody = { groupId?: string; personIds?: string[]; message: string; sendKey?: string };
type StatusResult = { status?: number };
const res = {} as express.Response;
const sendReq = (body: SendBody) => ({ body }) as express.Request<{}, {}, SendBody>;
const previewReq = (body: { personIds?: string[] }) => ({ body }) as express.Request<{}, {}, { personIds?: string[] }>;

const people = [
  { id: "p1", firstName: "Donald", lastName: "Clark", displayName: "Donald Clark", mobilePhone: "+15550001" },
  { id: "p2", firstName: "Carol", lastName: "Clark", displayName: "Carol Clark", mobilePhone: "+1 555-0001" },
  { id: "p3", firstName: "Ann", lastName: "Lee", displayName: "Ann Lee", mobilePhone: "+15550003", smsOptedOut: 1 },
  { id: "p4", firstName: "Bob", lastName: "Ray", displayName: "Bob Ray", mobilePhone: "" }
];

function makeController(granted = true) {
  const loadByIds = mock.fn(async () => people);
  const store = fakeSendRepos();
  const { repos } = store;
  getRepos.mock.mockImplementation(async () => ({ person: { loadByIds } }));
  const controller = new TextingController();
  const au = { churchId: "c1", personId: "sender", jwt: "jwt", checkAccess: () => granted };
  Object.assign(controller, { repos, actionWrapper: (_req: express.Request, _res: express.Response, action: (user: typeof au) => unknown) => action(au) });
  return { controller, repos, logs: store.logs, loadByIds };
}

beforeEach(() => {
  provider.sendBulk = mock.fn();
  provider.sendMessage = mock.fn();
  axios.get = mock.fn();
});

describe("TextingController people sends", () => {
  it("previews the selected people without calling the group endpoint", async () => {
    const { controller } = makeController();
    const result = await controller.previewPeople(previewReq({ personIds: ["p1", "p2", "p3", "p4"] }), res);
    assert.deepEqual(result, { totalMembers: 4, eligibleCount: 1, optedOutCount: 1, noPhoneCount: 1 });
    assert.equal(axios.get.mock.callCount(), 0);
  });

  it("texts the selected people, skipping opted-out, missing and repeated numbers", async () => {
    const { controller, repos, logs, loadByIds } = makeController();
    provider.sendBulk.mock.mockImplementation(async () => [{ success: true }]);
    const result = await controller.sendToGroup(sendReq({ personIds: ["p1", "p2", "p3", "p4", "p1"], message: "Practice is at 7" }), res);
    assertCalledWith(loadByIds, "c1", ["p1", "p2", "p3", "p4"]);
    assert.deepEqual(provider.sendBulk.mock.calls[0].arguments[1], ["+15550001"]);
    assert.deepEqual(result, { jobId: "job1", finished: true, totalMembers: 4, recipientCount: 1, successCount: 1, failCount: 0, pendingCount: 0, optedOutCount: 1, noPhoneCount: 1 });
    assert.equal(repos.sentText.save.mock.calls[0].arguments[0].groupId, undefined);
    assert.deepEqual(logs.map((l) => l.personId), ["p1", "p3"]);
  });

  it("can send the same message again once the account has credit", async () => {
    const { controller } = makeController();
    const body = { personIds: ["p1"], message: "Practice is at 7", sendKey: "0123456789abcdef" };
    provider.sendBulk.mock.mockImplementation(async () => [{ success: false, error: "insufficient_credits" }]);
    assert.equal(((await controller.sendToGroup(sendReq(body), res)) as StatusResult).status, 400);
    provider.sendBulk.mock.mockImplementation(async () => [{ success: true }]);
    assert.equal(((await controller.sendToGroup(sendReq(body), res)) as { successCount?: number }).successCount, 1);
  });

  it("requires a group or people", async () => {
    const { controller } = makeController();
    const result = (await controller.sendToGroup(sendReq({ personIds: [], message: "Hi" }), res)) as StatusResult;
    assert.equal(result.status, 400);
  });

  it("refuses people without texting permission", async () => {
    const { controller } = makeController(false);
    assert.equal(((await controller.previewPeople(previewReq({ personIds: ["p1"] }), res)) as StatusResult).status, 401);
    assert.equal(((await controller.sendToGroup(sendReq({ personIds: ["p1"], message: "Hi" }), res)) as StatusResult).status, 401);
  });
});
