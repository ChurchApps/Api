import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type express from "express";
import type { PersonMergeRequest } from "../../helpers/PersonMergeHelper.js";

const permission = (contentType: string, ...actions: string[]) => Object.fromEntries(actions.map((a) => [a, `${contentType}.${a}`]));
const Permissions = {
  people: permission("people", "view", "edit", "editSelf"),
  groupMembers: permission("groupMembers", "view", "edit"),
  attendance: permission("attendance", "view", "edit"),
  donations: permission("donations", "view", "edit", "enter"),
  forms: permission("forms", "admin", "edit")
};
const READ = ["people.edit", "people.view", "groupMembers.view", "attendance.view", "donations.view", "forms.edit"];

mock.module("../MembershipBaseController.js", { exports: { MembershipBaseController: class {} } });
mock.module("../../helpers/index.js", {
  exports: {
    PersonConditionHelper: {},
    ListRuleHelper: {},
    Permissions,
    PersonHelper: {},
    UserChurchHelper: {},
    Environment: {},
    LoginRateLimiter: { getClientIp: () => "10.0.0.1" },
    PublicPersonRateLimiter: {},
    PublicEmailThrottle: {},
    PublicChurchContext: {}
  }
});
class PersonMergeNotFound extends Error {}
let merge = mock.fn(async (_repos: unknown, _au: unknown, _request: PersonMergeRequest): Promise<unknown> => ({ id: "w" }));
mock.module("../../helpers/PersonMergeHelper.js", { exports: { PersonMergeHelper: { merge: (...args: Parameters<typeof merge>) => merge(...args) }, PersonMergeNotFound } });
mock.module("../../helpers/CustomFieldPermissionHelper.js", { exports: { CustomFieldPermissionHelper: { canViewField: (_au: unknown, f: { view: boolean }) => f.view, canEditField: (_au: unknown, f: { edit: boolean }) => f.edit } } });
let visits: unknown[] = [];
let canReassign = true;
mock.module("../../../../shared/modules/index.js", {
  exports: {
    getAttendanceModuleGateway: () => ({ loadVisitsByPerson: async () => visits }),
    getGivingModuleGateway: () => ({ canReassignDonations: async () => canReassign })
  }
});
mock.module("../../../../shared/helpers/TransactionalEmailHelper.js", { exports: { TransactionalEmailHelper: {} } });
mock.module("../../../../shared/webhooks/index.js", { exports: { WebhookDispatcher: { emit: mock.fn() } } });
mock.module("@churchapps/apihelper", { exports: { ArrayHelper: { getIds: (): string[] => [], getUnique: (a: unknown[]) => [...new Set(a)] }, FileStorageHelper: {} } });

const { PersonController } = await import("../PersonController.js");

interface Setup {
  permissions?: string[];
  groups?: unknown[];
  submissions?: { formId: string }[];
  fields?: { id: string; name: string; view: boolean; edit: boolean }[];
  formPermissions?: { contentId: string }[];
  forms?: string[];
}

async function run(body: unknown, { permissions = READ, groups = [], submissions = [], fields = [], formPermissions = [], forms = [] }: Setup = {}) {
  const loaded: string[] = [];
  const au = { id: "u1", churchId: "c1", personId: "me", checkAccess: (p: string) => permissions.includes(p) };
  const controller = new PersonController();
  Object.assign(controller, {
    repos: {
      person: { load: async (churchId: string, id: string) => { loaded.push(`${churchId}/${id}`); return ["w", "l", "me"].includes(id) ? { id } : null; } },
      groupMember: { loadForPerson: async () => groups },
      formSubmission: { loadForContent: async () => submissions },
      personFieldValue: { loadForPerson: async () => fields.map((f) => ({ fieldId: f.id, value: "x" })) },
      customField: { loadByIds: async () => fields, convertAllToModel: (f: unknown) => f },
      memberPermission: { loadFormsByPerson: async () => formPermissions }
    },
    formAccess: async (_au: unknown, formId: string) => forms.includes(formId),
    actionWrapper: (_req: unknown, _res: unknown, action: (user: typeof au) => Promise<unknown>) => action(au),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  const result = await controller.merge({ body } as express.Request, {} as express.Response) as { status?: number; id?: string };
  return { result, loaded };
}

const ids = { winnerId: "w", loserId: "l" };

describe("PersonController POST /merge", () => {
  beforeEach(() => {
    merge = mock.fn(async () => ({ id: "w" }));
    visits = [];
    canReassign = true;
  });

  for (const [name, body, status] of [
    ["no body", undefined, 400],
    ["a missing id", { winnerId: "w" }, 400],
    ["an id that is not text", { winnerId: ["w"], loserId: "l" }, 400],
    ["the same person twice", { winnerId: "w", loserId: "w" }, 400],
    ["the caller's own record as the one removed", { winnerId: "w", loserId: "me" }, 400],
    ["person fields that are not an object", { ...ids, person: [] }, 400],
    ["a person outside the church, or already removed", { winnerId: "w", loserId: "elsewhere" }, 404]
  ] as [string, unknown, number][]) {
    it(`answers ${status} for ${name}`, async () => {
      const { result } = await run(body);
      assert.equal(result.status, status);
      assert.equal(merge.mock.callCount(), 0);
    });
  }

  it("looks both people up in the caller's church and passes the resolved fields on", async () => {
    const person = { name: { first: "A" } };
    const { result, loaded } = await run({ ...ids, person });
    assert.equal(result.id, "w");
    assert.deepEqual(loaded, ["c1/w", "c1/l"]);
    assert.deepEqual(merge.mock.calls[0].arguments[2], { ...ids, person, managedFormIds: [], ipAddress: "10.0.0.1" });
  });

  for (const missing of READ) {
    it(`needs ${missing}`, async () => {
      const { result } = await run(ids, { permissions: READ.filter((p) => p !== missing) });
      assert.equal(result.status, 401);
      assert.equal(merge.mock.callCount(), 0);
    });
  }

  it("needs edit rights only for areas the removed person has records in", async () => {
    assert.equal((await run(ids, { groups: [{}] })).result.status, 401);
    assert.equal((await run(ids, { groups: [{}], permissions: [...READ, "groupMembers.edit"] })).result.id, "w");
    visits = [{}];
    assert.equal((await run(ids)).result.status, 401);
    assert.equal((await run(ids, { permissions: [...READ, "attendance.edit"] })).result.id, "w");
    visits = [];
    canReassign = false;
    assert.equal((await run(ids)).result.status, 401);
  });

  it("needs access to each form the removed person answered", async () => {
    assert.equal((await run(ids, { submissions: [{ formId: "f1" }, { formId: "f2" }], forms: ["f1"] })).result.status, 401);
    assert.equal((await run(ids, { submissions: [{ formId: "f1" }], forms: ["f1"] })).result.id, "w");
    assert.equal((await run(ids, { submissions: [{ formId: "deleted" }], permissions: [...READ, "forms.admin"] })).result.id, "w");
  });

  it("stops on a field the caller sees but cannot edit, not on one hidden from them", async () => {
    assert.equal((await run(ids, { fields: [{ id: "f", name: "Locked", view: true, edit: false }] })).result.status, 401);
    assert.equal((await run(ids, { fields: [{ id: "f", name: "Hidden", view: false, edit: false }] })).result.id, "w");
  });

  it("carries over form access only for forms the caller manages", async () => {
    await run(ids, { formPermissions: [{ contentId: "f1" }, { contentId: "f2" }], forms: ["f2"] });
    assert.deepEqual(merge.mock.calls[0].arguments[2].managedFormIds, ["f2"]);
  });

  it("answers 404 when the person disappears before the merge starts, and reports other failures", async () => {
    merge = mock.fn(async () => { throw new PersonMergeNotFound(); });
    assert.equal((await run(ids)).result.status, 404);
    merge = mock.fn(async () => { throw new Error("storage"); });
    await assert.rejects(run(ids), /storage/);
  });
});
