import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type express from "express";
import { isDeepStrictEqual } from "node:util";
import { callArgs, objectContains } from "../../../../__tests__/assertHelpers.js";
mock.module("../MembershipBaseController.js", { exports: { MembershipBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../helpers/index.js", { exports: { Permissions: { domain: { admin: "domainAdmin" }, people: { edit: "peopleEdit", viewConfidentialNotes: "peopleViewConfidentialNotes" } } } });

const exportPersonData = mock.fn(async (..._args: unknown[]) => ({ exportedAt: "now" }));
mock.module("../../helpers/GdprExportHelper.js", { exports: { GdprExportHelper: { exportPersonData: (...args: unknown[]) => exportPersonData.apply(null, args) } } });
const anonymize = mock.fn();
mock.module("../../helpers/GdprErasureHelper.js", { exports: { GdprErasureHelper: { anonymize } } });
mock.module("../../../../shared/webhooks/WebhookDispatcher.js", { exports: { WebhookDispatcher: { emit: mock.fn() } } });

const { GdprController } = await import("../GdprController.js");

// toHaveBeenCalledWith("c1", "p1", { repos: true }, { includeConfidentialNotes, au: expect.objectContaining({ churchId: "c1" }) })
function assertExportedWith(includeConfidentialNotes: boolean) {
  const calls = callArgs(exportPersonData);
  assert.ok(calls.some((args) => {
    const [churchId, personId, repos, opts] = args as [unknown, unknown, unknown, { au?: unknown }];
    const { au, ...rest } = opts ?? {};
    return args.length === 4 && isDeepStrictEqual([churchId, personId, repos, rest], ["c1", "p1", { repos: true }, { includeConfidentialNotes }]) && "au" in (opts ?? {}) && objectContains(au, { churchId: "c1" });
  }), `expected an export call, got ${JSON.stringify(calls)}`);
}

const res = {} as express.Response;
const asRequest = (partial: Partial<express.Request>) => partial as express.Request;

function makeController(access: string[]) {
  const controller = new GdprController();
  Object.assign(controller, {
    repos: { repos: true },
    actionWrapper: (_req: express.Request, _res: express.Response, action: (au: { churchId: string; checkAccess: (perm: string) => boolean }) => unknown) =>
      action({ churchId: "c1", checkAccess: (perm: string) => access.includes(perm) }),
    denyAccess: () => ({ status: 401 })
  });
  return controller;
}

describe("GdprController.exportPerson", () => {
  beforeEach(() => exportPersonData.mock.resetCalls());

  it("denies people edit without domain admin", async () => {
    const result = await makeController(["peopleEdit"]).exportPerson(asRequest({ params: { personId: "p1" } }), res);
    assert.deepEqual(result, { status: 401 });
    assert.equal(exportPersonData.mock.callCount(), 0);
  });

  it("exports without confidential notes when the caller lacks that permission", async () => {
    await makeController(["domainAdmin"]).exportPerson(asRequest({ params: { personId: "p1" } }), res);
    assertExportedWith(false);
  });

  it("exports with confidential notes when the caller holds that permission", async () => {
    await makeController(["domainAdmin", "peopleViewConfidentialNotes"]).exportPerson(asRequest({ params: { personId: "p1" } }), res);
    assertExportedWith(true);
  });
});

describe("GdprController.anonymizePerson", () => {
  const repos = { userChurch: { loadByPersonId: async () => null }, person: { load: async () => ({ id: "p1" }) } };
  const run = (access: string[]) => Object.assign(makeController(access), { repos }).anonymizePerson(asRequest({ params: { personId: "p1" } }), res);

  it("needs domain admin, not just people edit", async () => {
    assert.deepEqual(await run(["peopleEdit"]), { status: 401 });
    assert.equal(anonymize.mock.callCount(), 0);
    assert.deepEqual(await run(["domainAdmin"]), {});
    assert.equal(anonymize.mock.callCount(), 1);
  });
});
