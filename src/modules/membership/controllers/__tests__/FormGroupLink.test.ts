import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";
import type { AuthenticatedUser } from "@churchapps/apihelper";
import type { Answer, Form, FormSubmission, Question } from "../../models/index.js";

const contentGateway = { loadEventsForGroup: mock.fn(async (): Promise<unknown[]> => []), loadEvent: mock.fn(async (): Promise<unknown> => null) };

mock.module("../../../../shared/infrastructure/index.js", { exports: { BaseController: class { constructor(_m: string) {} } } });
mock.module("../../helpers/index.js", {
  exports: {
    Permissions: { forms: { admin: "formsAdmin", edit: "formsEdit" } },
    Environment: { supportEmail: "s@t", b1AdminRoot: "http://b1" },
    ConversationalFormHelper: { extractContact: mock.fn(), findOrCreatePerson: mock.fn(), applyTokens: mock.fn() },
    UserChurchHelper: { createForGroupMember: mock.fn() }
  }
});
mock.module("../../models/index.js", { exports: {} });
mock.module("../../../../shared/webhooks/index.js", { exports: { WebhookDispatcher: { emit: mock.fn() } } });
mock.module("../../../../shared/helpers/TransactionalEmailHelper.js", { exports: { TransactionalEmailHelper: { sendTransactional: mock.fn() } } });
mock.module("../../../../shared/helpers/NotificationService.js", { exports: { NotificationService: { createNotifications: mock.fn() } } });
mock.module("../../../../shared/helpers/CaptchaPass.js", { exports: { CaptchaPass: { verify: () => true } } });
mock.module("../../../../shared/modules/index.js", { exports: { getMembershipModuleGateway: () => ({}), getContentModuleGateway: () => contentGateway } });

const { MembershipBaseController } = await import("../MembershipBaseController.js");
const { FormController } = await import("../FormController.js");
const { FormSubmissionController } = await import("../FormSubmissionController.js");

interface UserOpts { groupIds?: string[]; leaderGroupIds?: string[]; perms?: string[] }

interface FakeUser {
  id: string;
  churchId: string;
  personId: string;
  groupIds: string[];
  leaderGroupIds: string[];
  checkAccess: AuthenticatedUser["checkAccess"];
}

interface GroupFormItem { id: string; name: string; description?: string; open: boolean }

interface GroupSubmissions {
  form: Form;
  event?: { id: string; title: string; start: Date };
  questions: Question[];
  submissions: FormSubmission[];
}

interface JsonOut { obj: unknown; status: number }

const req = {} as express.Request;
const res = {} as express.Response;

function makeReq(r: Partial<express.Request>): express.Request {
  return r as express.Request;
}

const day = 24 * 60 * 60 * 1000;
const forms: Record<string, Form> = {
  linked: { id: "linked", churchId: "c1", name: "Outreach report", contentType: "form", groupId: "g1", archived: false },
  closed: { id: "closed", churchId: "c1", name: "Last year", contentType: "form", groupId: "g1", archived: false, accessEndTime: new Date(Date.now() - 10 * day) },
  other: { id: "other", churchId: "c1", name: "Other group", contentType: "form", groupId: "g2", archived: false },
  camp: { id: "camp", churchId: "c1", name: "Camp sign-up", contentType: "form", archived: false }
};

function au(opts: UserOpts = {}): FakeUser {
  return { id: "u1", churchId: "c1", personId: "p1", groupIds: opts.groupIds ?? [], leaderGroupIds: opts.leaderGroupIds ?? [], checkAccess: (p) => (opts.perms ?? []).includes(String(p)) };
}

function repos() {
  return {
    form: {
      load: mock.fn(async (_c: string, id: string) => forms[id] ?? null),
      loadByIds: mock.fn(async (_c: string, ids: string[]) => ids.map((id) => forms[id]).filter(Boolean)),
      loadWithMemberPermissions: mock.fn(async (): Promise<unknown> => null),
      loadForGroup: mock.fn(async (_c: string, groupId: string) => Object.values(forms).filter((f) => f.groupId === groupId)),
      convertToModel: (_c: string, d: Form) => d,
      convertAllToModel: (_c: string, d: Form[]) => d
    },
    formSubmission: {
      load: mock.fn(async (_c: string, id: string) => (id === "s1" ? { id: "s1", formId: "linked", contentType: "form", contentId: "linked" } : id === "s2" ? { id: "s2", formId: "camp", contentType: "event", contentId: "e1" } : null)),
      loadByFormId: mock.fn(async (): Promise<FormSubmission[]> => []),
      loadByFormIds: mock.fn(async (_c: string, ids: string[]) => ids.includes("linked") ? [{ id: "s1", formId: "linked" }] : []),
      loadForContentIds: mock.fn(async (_c: string, type: string, ids: string[]) => type === "event" && ids.includes("e1") ? [
        { id: "s2", formId: "camp", contentType: "event", contentId: "e1", submittedBy: "p9" },
        { id: "old", formId: "other", contentType: "event", contentId: "e1", submittedBy: "p9" }
      ] : []),
      convertToModel: (_c: string, d: FormSubmission) => d,
      convertAllToModel: (_c: string, d: FormSubmission[]) => d
    },
    person: { loadByIds: mock.fn(async () => [{ id: "p9", displayName: "Donald Clark" }]) },
    question: {
      loadForForm: mock.fn(async () => [{ id: "q1", title: "How many people did you meet?" }]),
      loadForForms: mock.fn(async (_c: string, ids: string[]) => ids.map((formId) => ({ id: "q-" + formId, formId }))),
      convertAllToModel: (_c: string, d: Question[]) => d
    },
    answer: {
      loadForFormSubmission: mock.fn(async () => [{ id: "a1", questionId: "q1", value: "12" }]),
      loadForFormSubmissions: mock.fn(async () => [{ id: "a1", formSubmissionId: "s1", questionId: "q1", value: "12" }, { id: "a2", formSubmissionId: "s2", questionId: "q1", value: "3" }]),
      convertAllToModel: (_c: string, d: Answer[]) => d
    }
  };
}

function wire<T>(controller: T, user: FakeUser, data = repos()): T {
  Object.assign(controller, {
    repos: data,
    actionWrapper: (_req: express.Request, _res: express.Response, action: (u: FakeUser) => Promise<unknown>) => action(user),
    json: (obj: unknown, status: number) => ({ obj, status }),
    include: () => true
  });
  return controller;
}

describe("form linked to a group: leader view access", () => {
  it("lets a leader of the form's group view its submissions", async () => {
    const c = wire(new MembershipBaseController(), au({ leaderGroupIds: ["g1"] }));
    assert.equal(await c.formAccess(au({ leaderGroupIds: ["g1"] }) as AuthenticatedUser, "linked", "view"), true);
  });

  it("does not let that leader manage (edit/delete) the form", async () => {
    const c = wire(new MembershipBaseController(), au({ leaderGroupIds: ["g1"] }));
    assert.equal(await c.formAccess(au({ leaderGroupIds: ["g1"] }) as AuthenticatedUser, "linked"), false);
  });

  it("refuses a plain member of the group and a leader of another group", async () => {
    const c = wire(new MembershipBaseController(), au());
    assert.equal(await c.formAccess(au({ groupIds: ["g1"] }) as AuthenticatedUser, "linked", "view"), false);
    assert.equal(await c.formAccess(au({ leaderGroupIds: ["g2"] }) as AuthenticatedUser, "linked", "view"), false);
  });

  it("GET /formsubmissions/:id lets the group leader read one submission", async () => {
    const user = au({ leaderGroupIds: ["g1"] });
    const c = wire(new FormSubmissionController(), user);
    const result = (await c.get("s1", makeReq({ query: {} }), res)) as FormSubmission & { status?: number };
    assert.equal(result.status, undefined);
    assert.equal(result.id, "s1");
  });

  it("GET /formsubmissions/:id refuses a plain member", async () => {
    const c = wire(new FormSubmissionController(), au({ groupIds: ["g1"] }));
    const result = (await c.get("s1", makeReq({ query: {} }), res)) as JsonOut;
    assert.equal(result.status, 401);
  });

  it("GET /formsubmissions/:id lets the leader of an event's group read its registration answers", async () => {
    contentGateway.loadEvent.mock.mockImplementationOnce(async () => ({ id: "e1", groupId: "g1", formId: "camp" }));
    const c = wire(new FormSubmissionController(), au({ leaderGroupIds: ["g1"] }));
    const result = (await c.get("s2", makeReq({ query: {} }), res)) as FormSubmission;
    assert.equal(result.id, "s2");
  });
});

describe("GET /forms/group/:groupId", () => {
  it("lists open linked forms to a group member, without submission data", async () => {
    const c = wire(new FormController(), au({ groupIds: ["g1"] }));
    const result = (await c.getForGroup("g1", req, res)) as GroupFormItem[];
    assert.deepEqual(result.map((f) => f.id), ["linked"]);
    assert.deepEqual(result[0], { id: "linked", name: "Outreach report", description: undefined, open: true });
  });

  it("also lists closed linked forms to a leader, flagged closed", async () => {
    const c = wire(new FormController(), au({ groupIds: ["g1"], leaderGroupIds: ["g1"] }));
    const result = (await c.getForGroup("g1", req, res)) as GroupFormItem[];
    assert.deepEqual(result.map((f) => [f.id, f.open]), [["linked", true], ["closed", false]]);
  });

  it("lists open and closed linked forms to a forms admin outside the group", async () => {
    const c = wire(new FormController(), au({ perms: ["formsAdmin"] }));
    const result = (await c.getForGroup("g1", req, res)) as GroupFormItem[];
    assert.deepEqual(result.map((f) => [f.id, f.open]), [["linked", true], ["closed", false]]);
  });

  it("refuses someone outside the group", async () => {
    const c = wire(new FormController(), au({ groupIds: ["g2"] }));
    const result = (await c.getForGroup("g1", req, res)) as JsonOut;
    assert.equal(result.status, 401);
  });
});

describe("GET /formsubmissions/formId/:formId", () => {
  it("names each submitter for a viewer who cannot list people", async () => {
    const user = au({ leaderGroupIds: ["g1"] });
    const data = repos();
    const c = wire(new FormSubmissionController(), user, data);
    data.formSubmission.loadByFormId.mock.mockImplementation(async () => [
      { id: "s1", formId: "linked", submittedBy: "p2" },
      { id: "s2", formId: "linked", contentType: "person", contentId: "p3", submittedBy: "p2" },
      { id: "s3", formId: "linked" }
    ]);
    data.person.loadByIds.mock.mockImplementation(async () => [{ id: "p2", displayName: "Donald Clark" }, { id: "p3", displayName: "Emily Davis" }]);
    const result = (await c.getByFormId("linked", req, res)) as FormSubmission[];
    assert.deepEqual(result.map((s) => s.answers.map((answer) => answer.id)), [["a1"], ["a2"], []]);
    assert.deepEqual(result.map((s) => s.personName), ["Donald Clark", "Emily Davis", null]);
  });
});

describe("GET /formsubmissions/group/:groupId", () => {
  it("returns linked form and event registration answers to a leader", async () => {
    contentGateway.loadEventsForGroup.mock.mockImplementationOnce(async () => [{ id: "e1", title: "Men's retreat", groupId: "g1", formId: "camp" }]);
    const c = wire(new FormSubmissionController(), au({ groupIds: ["g1"], leaderGroupIds: ["g1"] }));
    const result = (await c.getForGroup("g1", req, res)) as GroupSubmissions[];
    assert.deepEqual(result.map((r) => r.form.id), ["linked", "closed", "camp"]);
    assert.equal(result[0].submissions[0].answers[0].value, "12");
    assert.deepEqual(result[2].event, { id: "e1", title: "Men's retreat", start: undefined });
    assert.deepEqual(result[2].submissions.map((s) => s.id), ["s2"]);
    assert.equal(result[2].submissions[0].personName, "Donald Clark");
    assert.deepEqual(result[2].submissions[0].answers.map((a) => a.value), ["3"]);
  });

  it("batches repeated event forms and scopes submissions to the event and current form", async () => {
    contentGateway.loadEventsForGroup.mock.mockImplementationOnce(async () => [
      { id: "e2", title: "Summer", formId: "camp" },
      { id: "e1", title: "Spring", formId: "camp" },
      { id: "e3", title: "Winter", formId: "deleted" }
    ]);
    const data = repos();
    const c = wire(new FormSubmissionController(), au({ leaderGroupIds: ["g1"] }), data);
    const result = (await c.getForGroup("g1", req, res)) as GroupSubmissions[];
    assert.deepEqual(result.map((r) => r.event?.id), [undefined, undefined, "e2", "e1"]);
    assert.deepEqual(result.map((r) => r.submissions.map((s) => s.id)), [["s1"], [], [], ["s2"]]);
    assert.deepEqual(result.map((r) => r.questions[0].formId), ["linked", "closed", "camp", "camp"]);
    assert.deepEqual(data.form.loadByIds.mock.calls.map((c) => c.arguments), [["c1", ["camp", "deleted"]]]);
    assert.deepEqual(data.formSubmission.loadForContentIds.mock.calls.map((c) => c.arguments), [["c1", "event", ["e2", "e1"]]]);
    assert.deepEqual(data.formSubmission.loadByFormIds.mock.calls.map((c) => c.arguments), [["c1", ["linked", "closed"]]]);
    assert.deepEqual(data.question.loadForForms.mock.calls.map((c) => c.arguments), [["c1", ["linked", "closed", "camp"]]]);
    assert.deepEqual(data.answer.loadForFormSubmissions.mock.calls.map((c) => c.arguments), [["c1", ["s1", "s2"]]]);
  });

  it("refuses a plain member", async () => {
    const c = wire(new FormSubmissionController(), au({ groupIds: ["g1"] }));
    const result = (await c.getForGroup("g1", req, res)) as JsonOut;
    assert.equal(result.status, 401);
  });
});
