import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import { isDeepStrictEqual } from "node:util";
import type express from "express";
import { callArgs } from "../../../../__tests__/assertHelpers.js";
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

type GroupReq = express.Request<{}, {}, { groupId: string; message: string }>;
type PersonReq = express.Request<{}, {}, { personId: string; phoneNumber: string; message: string; personName?: string }>;

function makeController() {
  const store = fakeSendRepos();
  const repos = { ...store.repos, deliveryLog: { ...store.repos.deliveryLog, save: mock.fn(async (m: unknown) => m) } };
  getRepos.mock.mockImplementation(async () => ({
    church: { load: mock.fn(async () => ({ id: "c1", name: "Grace Community" })) },
    person: { loadByIds: mock.fn(async () => [{ id: "p1", firstName: "Donald", lastName: "Clark", displayName: "Donald Clark", mobilePhone: "+15550001" }, { id: "p2", firstName: "Carol", lastName: "Clark", displayName: "Carol Clark", mobilePhone: "+15550002" }]) }
  }));
  const controller = new TextingController();
  const au = { churchId: "c1", personId: "sender", jwt: "jwt", checkAccess: () => true };
  Object.assign(controller, {
    repos,
    actionWrapper: (_req: express.Request, _res: express.Response, action: (a: typeof au) => unknown) => action(au)
  });
  return { controller, repos };
}

// toHaveBeenCalledWith(expect.anything(), ...rest)
const assertCalledWithAnythingThen = (fn: Parameters<typeof callArgs>[0], ...rest: unknown[]) =>
  assert.ok(callArgs(fn).some((args) => args.length === rest.length + 1 && args[0] !== null && args[0] !== undefined && isDeepStrictEqual(args.slice(1), rest)), `expected a call with (anything, ${JSON.stringify(rest).slice(1, -1)})`);

function groupMember(personId: string, first: string, last: string, phone: string) {
  return { personId, person: { name: { first, last, display: first + " " + last }, contactInfo: { mobilePhone: phone } } };
}

beforeEach(() => {
  provider.sendBulk = mock.fn();
  provider.sendMessage = mock.fn();
  axios.get = mock.fn();
});

describe("TextingController merge fields", () => {
  it("resolves placeholders for the person being texted", async () => {
    const { controller, repos } = makeController();
    provider.sendMessage.mock.mockImplementation(async () => ({ success: true }));
    await controller.sendToPerson({ body: { personId: "p1", message: "Hi {{firstName}} {{lastName}}, from {{churchName}}" } } as PersonReq, {} as express.Response);
    assertCalledWithAnythingThen(provider.sendMessage, "+15550001", "Hi Donald Clark, from Grace Community");
    assert.equal(repos.sentText.save.mock.calls[0].arguments[0].message, "Hi Donald Clark, from Grace Community");
  });

  it("sends each group member their own resolved text when the message has placeholders", async () => {
    const { controller, repos } = makeController();
    axios.get.mock.mockImplementation(async () => ({ data: [groupMember("p1", "Donald", "Clark", "+15550001"), groupMember("p2", "Carol", "Clark", "+15550002")] }));
    provider.sendMessage.mock.mockImplementation(async () => ({ success: true }));
    const result = (await controller.sendToGroup({ body: { groupId: "g1", message: "Hi {{firstName}}" } } as GroupReq, {} as express.Response)) as { successCount: number };
    assert.equal(provider.sendBulk.mock.callCount(), 0);
    assertCalledWithAnythingThen(provider.sendMessage, "+15550001", "Hi Donald");
    assertCalledWithAnythingThen(provider.sendMessage, "+15550002", "Hi Carol");
    assert.equal(result.successCount, 2);
    assert.equal(repos.sentText.save.mock.calls[0].arguments[0].message, "Hi {{firstName}}");
  });

  it("keeps a single bulk send when the group message has no placeholders", async () => {
    const { controller } = makeController();
    axios.get.mock.mockImplementation(async () => ({ data: [groupMember("p1", "Donald", "Clark", "+15550001"), groupMember("p2", "Carol", "Clark", "+15550002")] }));
    provider.sendBulk.mock.mockImplementation(async () => [{ success: true }, { success: true }]);
    await controller.sendToGroup({ body: { groupId: "g1", message: "Practice is at 7" } } as GroupReq, {} as express.Response);
    assert.equal(provider.sendBulk.mock.callCount(), 1);
    assert.deepEqual(provider.sendBulk.mock.calls[0].arguments[1], ["+15550001", "+15550002"]);
    assert.equal(provider.sendMessage.mock.callCount(), 0);
  });
});
