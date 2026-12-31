import "reflect-metadata";
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock, type Mock } from "node:test";
import type express from "express";
import { assertCalledWith, assertCalledWithMatching, assertObjectContains, callArgs, objectContains } from "../../../../__tests__/assertHelpers.js";
import type { Answer, Form, FormSubmission, GroupMember, Person, Question } from "../../models/index.js";

type AnyMock = ReturnType<typeof mock.fn>;

mock.module("../MembershipBaseController.js", { exports: { MembershipBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
const extractContact: AnyMock = mock.fn();
const findOrCreatePerson: AnyMock = mock.fn();
mock.module("../../helpers/index.js", {
  exports: {
    Permissions: { forms: { admin: "formsAdmin", edit: "formsEdit" } },
    Environment: { messagingApi: "http://msg", supportEmail: "s@t", b1AdminRoot: "http://b1" },
    ConversationalFormHelper: { extractContact, findOrCreatePerson, applyTokens: mock.fn() },
    UserChurchHelper: { createForGroupMember: mock.fn() }
  }
});
const emit: AnyMock = mock.fn();
mock.module("../../../../shared/webhooks/index.js", { exports: { WebhookDispatcher: { emit } } });
const sendTransactional: AnyMock = mock.fn();
mock.module("../../../../shared/helpers/TransactionalEmailHelper.js", { exports: { TransactionalEmailHelper: { sendTransactional, fromAddress: (name?: string) => (name ? `"${name}" <support@churchapps.org>` : "support@churchapps.org"), replyAddress: (stored?: string | null) => (stored?.includes("@") ? stored : undefined) } } });
const axiosPost: AnyMock = mock.fn();
mock.module("axios", { exports: { default: { post: axiosPost }, post: axiosPost } });
const loadSetting: AnyMock = mock.fn();
mock.module("../../../../shared/modules/index.js", { exports: { getMembershipModuleGateway: () => ({ loadSetting }), getContentModuleGateway: () => ({ loadEvent: mock.fn(async (): Promise<unknown> => null), loadEventsForGroup: mock.fn(async (): Promise<unknown[]> => []) }) } });
const sharedEnv: { captchaEnforce: boolean } = { captchaEnforce: false };
mock.module("../../../../shared/helpers/Environment.js", { exports: { Environment: sharedEnv } });
const createNotifications: AnyMock = mock.fn();
mock.module("../../../../shared/helpers/NotificationService.js", { exports: { NotificationService: { createNotifications } } });

const { FormSubmissionController } = await import("../FormSubmissionController.js");
const { CaptchaPass } = await import("../../../../shared/helpers/CaptchaPass.js");
const { ChurchEmailLimiter } = await import("../../../../shared/helpers/ChurchEmailLimiter.js");

type TestUser = { churchId?: string; id?: string; personId?: string; checkAccess: () => boolean };
type JsonResult = { obj: unknown; status: number };
type SaveResult = (FormSubmission & { error?: string })[];
type IncludeRequest = { query?: { include?: string } };

interface FormSubmissionControllerOpts {
  form?: Form;
  formAccess?: Form | null;
  existingSubmission?: FormSubmission;
  existingAnswers?: Answer[];
  questions?: Question[];
  people?: Record<string, Person>;
  groupMembers?: GroupMember[];
  au?: TestUser;
  auChurchId?: string;
  auId?: string;
  formAccessOk?: boolean;
}

interface FormSubmissionTestRepos {
  form: { access: AnyMock; convertToModel: (c: string, data: Form) => Form; load?: AnyMock };
  formSubmission: {
    save: Mock<(s: FormSubmission) => Promise<FormSubmission>>;
    load: AnyMock;
    setPerson: AnyMock;
    convertToModel: (c: string, data: FormSubmission) => FormSubmission;
    loadForSubmitter?: AnyMock;
    convertAllToModel?: (c: string, data: FormSubmission[]) => FormSubmission[];
  };
  answer: {
    save: Mock<(a: Answer) => Promise<Answer>>;
    loadForFormSubmission: AnyMock;
    loadForFormSubmissions?: AnyMock;
    convertAllToModel?: (c: string, data: Answer[]) => Answer[];
  };
  question: { loadForForm: AnyMock; loadForForms?: AnyMock; convertAllToModel: (c: string, rows: Question[]) => Question[] };
  memberPermission: { loadByEmailNotification: AnyMock };
  church: { loadById: AnyMock };
  person: { loadByIds: AnyMock; load: AnyMock };
  groupMember: { loadForGroup: AnyMock; save: AnyMock };
  groupMemberHistory: { log: AnyMock };
}

const res = {} as express.Response;
const saveRequest = (body: FormSubmission[]) => ({ body }) as express.Request<{}, {}, FormSubmission[]>;
const personRequest = (personId: string | null) => ({ body: { personId } }) as express.Request<{}, {}, { personId: string | null }>;
const queryRequest = (parts: Partial<express.Request<{}, {}, null>>) => parts as express.Request<{}, {}, null>;

function formSubmissionController(opts: FormSubmissionControllerOpts = {}) {
  const formRow = opts.form ?? { id: "f1", churchId: "c1", name: "Connect", restricted: false };
  const repos: FormSubmissionTestRepos = {
    form: {
      access: mock.fn(async () => opts.formAccess === undefined ? formRow : opts.formAccess),
      convertToModel: (_c: string, data: Form) => data
    },
    formSubmission: {
      save: mock.fn(async (s: FormSubmission) => { if (!s.id) s.id = "sub1"; return s; }),
      load: mock.fn(async () => opts.existingSubmission ?? null),
      setPerson: mock.fn(async () => {}),
      convertToModel: (_c: string, data: FormSubmission) => data
    },
    answer: { save: mock.fn(async (a: Answer) => a), loadForFormSubmission: mock.fn(async () => opts.existingAnswers ?? []) },
    question: { loadForForm: mock.fn(async () => opts.questions ?? [{ id: "q1" }]), convertAllToModel: (_c: string, rows: Question[]) => rows },
    memberPermission: { loadByEmailNotification: mock.fn(async (): Promise<unknown[]> => []) },
    church: { loadById: mock.fn(async () => ({ id: "c1", name: "Test" })) },
    person: { loadByIds: mock.fn(async (): Promise<Person[]> => []), load: mock.fn(async (_c: string, id: string) => (opts.people ?? {})[id] ?? null) },
    groupMember: {
      loadForGroup: mock.fn(async () => opts.groupMembers ?? []),
      save: mock.fn(async (gm: GroupMember) => ({ ...gm, id: "gm1" }))
    },
    groupMemberHistory: { log: mock.fn() }
  };
  const au: TestUser = opts.au ?? { churchId: opts.auChurchId, id: opts.auId, checkAccess: () => false };
  const controller = new FormSubmissionController();
  Object.assign(controller, {
    repos,
    actionWrapper: (_req: express.Request, _res: express.Response, action: (user: TestUser) => unknown) => action(au),
    formAccess: mock.fn(async () => opts.formAccessOk ?? false),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return { controller, repos };
}

describe("FormSubmissionController.save churchId", () => {
  it("ignores a body churchId for another tenant and saves under the form church", async () => {
    const { controller, repos } = formSubmissionController({ auChurchId: "c1", auId: "u1" });
    const body = [{ formId: "f1", churchId: "otherChurch", answers: [{ questionId: "q1", value: "hi", churchId: "otherChurch" }] }];
    const result = (await controller.save(saveRequest(body), res)) as SaveResult;
    assert.equal(repos.formSubmission.save.mock.callCount(), 1);
    assert.equal(repos.formSubmission.save.mock.calls[0].arguments[0].churchId, "c1");
    assert.equal(repos.answer.save.mock.calls[0].arguments[0].churchId, "c1");
    assert.ok(callArgs(emit).some((a) => a.length === 3 && a[0] === "c1" && a[1] === "form.submission.created" && objectContains(a[2], { churchId: "c1" })));
    assert.equal(result[0].churchId, "c1");
  });

  it("lets an anonymous caller submit a public form to the form church", async () => {
    const { controller, repos } = formSubmissionController({ au: { checkAccess: () => false } });
    const result = (await controller.save(saveRequest([{ formId: "f1" }]), res)) as SaveResult;
    assert.equal(repos.formSubmission.save.mock.callCount(), 1);
    assert.equal(repos.formSubmission.save.mock.calls[0].arguments[0].churchId, "c1");
    assert.equal(result[0].churchId, "c1");
  });

  it("lets a signed-in person of the form's church submit a restricted form", async () => {
    const { controller, repos } = formSubmissionController({ auChurchId: "c1", auId: "u1", form: { id: "f1", churchId: "c1", name: "Members Only", restricted: true } });
    const result = (await controller.save(saveRequest([{ formId: "f1" }]), res)) as SaveResult;
    assert.equal(repos.formSubmission.save.mock.callCount(), 1);
    assert.equal(result[0].error, undefined);
  });

  it("refuses a restricted form to anonymous and other-church callers", async () => {
    const restricted = { id: "f1", churchId: "c1", name: "Members Only", restricted: true };
    for (const au of [{ checkAccess: () => false }, { churchId: "otherChurch", id: "u2", checkAccess: () => false }]) {
      const { controller, repos } = formSubmissionController({ au, form: restricted });
      const result = (await controller.save(saveRequest([{ formId: "f1" }]), res)) as SaveResult;
      assert.equal(repos.formSubmission.save.mock.callCount(), 0);
      assert.equal(result[0].error, "You're not allowed to submit Members Only");
    }
  });

  it("lets an authenticated other-church caller submit an unrestricted form under the form church", async () => {
    const { controller, repos } = formSubmissionController({ auChurchId: "otherChurch", auId: "u1" });
    const result = (await controller.save(saveRequest([{ formId: "f1", churchId: "otherChurch" }]), res)) as SaveResult;
    assert.equal(repos.formSubmission.save.mock.callCount(), 1);
    assert.equal(repos.formSubmission.save.mock.calls[0].arguments[0].churchId, "c1");
    assert.equal(result[0].churchId, "c1");
  });

  it("rejects a missing form", async () => {
    const { controller, repos } = formSubmissionController({ formAccess: null });
    const result = (await controller.save(saveRequest([{ formId: "missing" }]), res)) as SaveResult;
    assert.equal(repos.formSubmission.save.mock.callCount(), 0);
    assert.match(result[0].error, /not found/);
  });
});

describe("FormSubmissionController.save autoCreatePerson", () => {
  it("rewrites a pre-populated form contentType/contentId to the created person", async () => {
    extractContact.mock.mockImplementationOnce(() => ({ firstName: "Al", email: "al@example.com" }));
    findOrCreatePerson.mock.mockImplementationOnce(async () => ({ id: "p1", name: { first: "Al" } }));
    const { controller, repos } = formSubmissionController({ form: { id: "f1", churchId: "c1", name: "Connect", restricted: false, autoCreatePerson: true } });
    const body = [{ formId: "f1", contentType: "form", contentId: "f1", answers: [{ questionId: "q1", value: "al@example.com" }] }];
    await controller.save(saveRequest(body), res);
    assert.equal(findOrCreatePerson.mock.callCount(), 1);
    const saved = repos.formSubmission.save.mock.calls[0].arguments[0];
    assert.equal(saved.contentType, "person");
    assert.equal(saved.contentId, "p1");
  });
});

describe("FormSubmissionController.save group auto-add", () => {
  it("adds the resolved person to the form's group", async () => {
    extractContact.mock.mockImplementationOnce(() => ({ firstName: "Al", email: "al@example.com" }));
    findOrCreatePerson.mock.mockImplementationOnce(async () => ({ id: "p1", name: { first: "Al" } }));
    const { controller, repos } = formSubmissionController({ form: { id: "f1", churchId: "c1", name: "Camp", restricted: false, autoCreatePerson: true, groupId: "g1" } });
    await controller.save(saveRequest([{ formId: "f1", contentType: "form", contentId: "f1", answers: [] }]), res);
    assertCalledWithMatching(repos.groupMember.save, { churchId: "c1", groupId: "g1", personId: "p1" });
    assertCalledWith(repos.groupMemberHistory.log, "c1", "g1", "p1", "joined");
  });

  it("skips someone already on the roster", async () => {
    extractContact.mock.mockImplementationOnce(() => ({ firstName: "Al", email: "al@example.com" }));
    findOrCreatePerson.mock.mockImplementationOnce(async () => ({ id: "p1", name: { first: "Al" } }));
    const { controller, repos } = formSubmissionController({ form: { id: "f1", churchId: "c1", name: "Camp", restricted: false, autoCreatePerson: true, groupId: "g1" }, groupMembers: [{ personId: "p1" }] });
    await controller.save(saveRequest([{ formId: "f1", contentType: "form", contentId: "f1", answers: [] }]), res);
    assert.equal(repos.groupMember.save.mock.callCount(), 0);
  });

  it("only links (no auto-add) when the form does not create person records", async () => {
    const { controller, repos } = formSubmissionController({ auChurchId: "c1", auId: "u1", au: { churchId: "c1", id: "u1", personId: "p1", checkAccess: () => false }, form: { id: "f1", churchId: "c1", name: "Outreach", restricted: false, autoCreatePerson: false, groupId: "g1" } });
    await controller.save(saveRequest([{ formId: "f1", contentType: "person", contentId: "p1", answers: [] }]), res);
    assert.equal(repos.formSubmission.save.mock.callCount(), 1);
    assert.equal(repos.groupMember.save.mock.callCount(), 0);
  });

  it("leaves the roster alone when no group is linked", async () => {
    const { controller, repos } = formSubmissionController();
    await controller.save(saveRequest([{ formId: "f1" }]), res);
    assert.equal(repos.groupMember.save.mock.callCount(), 0);
  });
});

describe("FormSubmissionController.save tampering", () => {
  it("refuses to overwrite an existing submission for a caller who can't manage the form", async () => {
    const { controller, repos } = formSubmissionController({ auChurchId: "c1", auId: "u1", existingSubmission: { id: "sub9", formId: "f1" } });
    const result = (await controller.save(saveRequest([{ id: "sub9", formId: "f1", answers: [] }]), res)) as SaveResult;
    assert.equal(repos.formSubmission.save.mock.callCount(), 0);
    assert.match(result[0].error, /not allowed/);
  });

  it("lets a form manager edit a submission of that form and keeps only its own answer ids", async () => {
    const { controller, repos } = formSubmissionController({ auChurchId: "c1", auId: "u1", formAccessOk: true, existingSubmission: { id: "sub9", formId: "f1" }, existingAnswers: [{ id: "a1" }] });
    await controller.save(saveRequest([{ id: "sub9", formId: "f1", answers: [{ id: "a1", questionId: "q1", value: "x" }, { id: "foreign", questionId: "q1", value: "y" }] }]), res);
    assert.equal(repos.formSubmission.save.mock.callCount(), 1);
    const ids = repos.answer.save.mock.calls.map((c) => c.arguments[0].id);
    assert.deepEqual(ids, ["a1", undefined]);
  });

  it("drops a new submission's answer ids and answers to other forms' questions", async () => {
    const { controller, repos } = formSubmissionController({ auChurchId: "c1", auId: "u1" });
    await controller.save(saveRequest([{ formId: "f1", answers: [{ id: "victim", questionId: "q1", value: "x" }, { questionId: "otherQ", value: "y" }] }]), res);
    assert.equal(repos.answer.save.mock.callCount(), 1);
    assert.equal(repos.answer.save.mock.calls[0].arguments[0].id, undefined);
  });

  it("won't attach an anonymous submission to an arbitrary person", async () => {
    const { controller, repos } = formSubmissionController({ au: { checkAccess: () => false } });
    await controller.save(saveRequest([{ formId: "f1", contentType: "person", contentId: "victim" }]), res);
    assert.equal(repos.formSubmission.save.mock.calls[0].arguments[0].contentId, null);
  });

  it("rejects submissions after the form's access window closed", async () => {
    const { controller, repos } = formSubmissionController({ form: { id: "f1", churchId: "c1", name: "Camp", restricted: false, accessEndTime: new Date(Date.now() - 5 * 24 * 60 * 60 * 1000) } });
    const result = (await controller.save(saveRequest([{ formId: "f1" }]), res)) as SaveResult;
    assert.equal(repos.formSubmission.save.mock.callCount(), 0);
    assert.match(result[0].error, /not accepting/);
  });
});

describe("FormSubmissionController.save signed-in submitter", () => {
  it("links to the signed-in submitter rather than another person sharing their email", async () => {
    extractContact.mock.mockImplementationOnce(() => ({ firstName: "Al", email: "shared@example.com" }));
    findOrCreatePerson.mock.resetCalls();
    const { controller, repos } = formSubmissionController({
      au: { churchId: "c1", id: "u1", personId: "me", checkAccess: () => false },
      form: { id: "f1", churchId: "c1", name: "Connect", restricted: false, autoCreatePerson: true }
    });
    await controller.save(saveRequest([{ formId: "f1", contentType: "form", contentId: "f1", answers: [] }]), res);
    assert.equal(findOrCreatePerson.mock.callCount(), 0);
    const saved = repos.formSubmission.save.mock.calls[0].arguments[0];
    assert.equal(saved.contentType, "person");
    assert.equal(saved.contentId, "me");
  });

  it("still matches by email when a form manager enters a submission for someone else", async () => {
    extractContact.mock.mockImplementationOnce(() => ({ firstName: "Al", email: "al@example.com" }));
    findOrCreatePerson.mock.mockImplementationOnce(async () => ({ id: "p1", name: { first: "Al" } }));
    const { controller, repos } = formSubmissionController({
      au: { churchId: "c1", id: "u1", personId: "staff", checkAccess: () => false },
      formAccessOk: true,
      form: { id: "f1", churchId: "c1", name: "Connect", restricted: false, autoCreatePerson: true }
    });
    await controller.save(saveRequest([{ formId: "f1", contentType: "form", contentId: "f1", answers: [] }]), res);
    assert.equal(repos.formSubmission.save.mock.calls[0].arguments[0].contentId, "p1");
  });
});

describe("FormSubmissionController.setPerson", () => {
  const staff = { churchId: "c1", id: "u1", personId: "staff", checkAccess: () => false };
  const submission = { id: "sub9", churchId: "c1", formId: "f1", contentType: "person", contentId: "wrong", submittedBy: "wrong" };

  it("relinks a submission to a person in the same church without side effects", async () => {
    emit.mock.resetCalls();
    const { controller, repos } = formSubmissionController({ au: staff, formAccessOk: true, existingSubmission: submission, people: { p2: { id: "p2", churchId: "c1" } } });
    await controller.setPerson("sub9", personRequest("p2"), res);
    assertCalledWith(repos.formSubmission.setPerson, "c1", "sub9", "person", "p2", "wrong", "staff");
    assert.equal(emit.mock.callCount(), 0);
    assert.equal(repos.groupMember.save.mock.callCount(), 0);
    assert.equal(repos.formSubmission.save.mock.callCount(), 0);
  });

  it("unlinks a submission back to the form and clears the submitter", async () => {
    const { controller, repos } = formSubmissionController({ au: staff, formAccessOk: true, existingSubmission: submission });
    await controller.setPerson("sub9", personRequest(null), res);
    assertCalledWith(repos.formSubmission.setPerson, "c1", "sub9", "form", "f1", null, "staff");
  });

  it("rejects a person who isn't in the church", async () => {
    const { controller, repos } = formSubmissionController({ au: staff, formAccessOk: true, existingSubmission: submission, people: {} });
    const result = (await controller.setPerson("sub9", personRequest("otherChurchPerson"), res)) as JsonResult;
    assert.equal(result.status, 400);
    assert.equal(repos.formSubmission.setPerson.mock.callCount(), 0);
  });

  it("rejects a caller without access to the form", async () => {
    const { controller, repos } = formSubmissionController({ au: staff, formAccessOk: false, existingSubmission: submission, people: { p2: { id: "p2" } } });
    const result = (await controller.setPerson("sub9", personRequest("p2"), res)) as JsonResult;
    assert.equal(result.status, 401);
    assert.equal(repos.formSubmission.setPerson.mock.callCount(), 0);
  });

  it("returns 404 for a missing submission", async () => {
    const { controller, repos } = formSubmissionController({ au: staff, formAccessOk: true });
    const result = (await controller.setPerson("nope", personRequest(null), res)) as JsonResult;
    assert.equal(result.status, 404);
    assert.equal(repos.formSubmission.setPerson.mock.callCount(), 0);
  });
});

describe("FormSubmissionController.sendEmails notifications", () => {
  it("notifies the form's notification members in-process instead of the admin-only ping endpoint", async () => {
    const { controller, repos } = formSubmissionController();
    repos.memberPermission.loadByEmailNotification.mock.mockImplementation(async () => ([{ memberId: "p1" }, { memberId: "p2" }]));
    repos.person.loadByIds.mock.mockImplementation(async () => ([{ id: "p1" }, { id: "p2" }]));
    const form: Form = { id: "f1", name: "Connect" };
    await controller["sendEmails"]({ churchId: "c1", answers: [] }, [], form, "c1");
    assertCalledWith(createNotifications, ["p1", "p2"], "c1", "form", "f1", "New Form Submission: Connect");
    assert.equal(axiosPost.mock.callCount(), 0);
  });

  it("skips removed people who still have a notification member row", async () => {
    const { controller, repos } = formSubmissionController();
    sendTransactional.mock.resetCalls();
    createNotifications.mock.resetCalls();
    repos.memberPermission.loadByEmailNotification.mock.mockImplementation(async () => ([{ memberId: "p1" }, { memberId: "p2" }]));
    repos.person.loadByIds.mock.mockImplementation(async () => ([{ id: "p1", email: "michael@test.org" }, { id: "p2", email: "terry@test.org", removed: true }]));
    const form: Form = { id: "f1", name: "Contact Form" };
    await controller["sendEmails"]({ churchId: "c1", answers: [] }, [], form, "c1");
    assert.equal(sendTransactional.mock.callCount(), 1);
    assert.equal(sendTransactional.mock.calls[0].arguments[1], "michael@test.org");
    assertCalledWith(createNotifications, ["p1"], "c1", "form", "f1", "New Form Submission: Contact Form");
  });
});

describe("FormSubmissionController.getMy", () => {
  const rows = [
    { id: "s2", churchId: "c1", formId: "f2", submittedBy: "me", formName: "Camp", submissionDate: "2026-10-01" },
    { id: "s1", churchId: "c1", formId: "f1", submittedBy: "me", formName: "Connect", submissionDate: "2026-09-01" }
  ];
  function myController(au: TestUser) {
    const { controller, repos } = formSubmissionController({ au });
    repos.formSubmission.loadForSubmitter = mock.fn(async () => rows);
    repos.formSubmission.convertAllToModel = (_c: string, data: FormSubmission[]) => data.map((d) => ({ ...d }));
    repos.question.loadForForms = mock.fn(async (_c: string, ids: string[]) => ids.map((formId) => ({ id: "q-" + formId, formId })));
    repos.answer.loadForFormSubmissions = mock.fn(async () => [{ id: "a1", formSubmissionId: "s1", questionId: "q-f1", value: "Yes" }, { id: "a2", formSubmissionId: "s2", questionId: "q-f2", value: "Blue" }]);
    repos.answer.convertAllToModel = (_c: string, data: Answer[]) => data;
    Object.assign(controller, { include: (req: IncludeRequest, item: string) => (req.query?.include || "").split(",").includes(item) });
    return { controller, repos };
  }

  it("returns only the caller's own submissions without forms permission", async () => {
    const { controller, repos } = myController({ churchId: "c1", id: "u1", personId: "me", checkAccess: () => false });
    const result = (await controller.getMy(queryRequest({ query: {} }), res)) as FormSubmission[];
    assertCalledWith(repos.formSubmission.loadForSubmitter, "c1", "me");
    assert.deepEqual(result.map((s) => s.id), ["s2", "s1"]);
    assert.equal(result[0].answers, undefined);
    assert.equal(repos.question.loadForForms.mock.callCount(), 0);
    assert.equal(repos.answer.loadForFormSubmissions.mock.callCount(), 0);
  });

  it("attaches each submission's questions and answers when asked", async () => {
    const { controller, repos } = myController({ churchId: "c1", id: "u1", personId: "me", checkAccess: () => false });
    const result = (await controller.getMy(queryRequest({ query: { include: "questions,answers" } }), res)) as FormSubmission[];
    assertCalledWith(repos.question.loadForForms, "c1", ["f2", "f1"]);
    assertCalledWith(repos.answer.loadForFormSubmissions, "c1", ["s2", "s1"]);
    assert.deepEqual(result[1].questions, [{ id: "q-f1", formId: "f1" }]);
    assert.equal(result[1].answers.length, 1);
    assertObjectContains(result[1].answers[0], { id: "a1", value: "Yes" });
    assert.equal(result[0].answers.length, 1);
    assertObjectContains(result[0].answers[0], { id: "a2", value: "Blue" });
  });

  it("rejects a caller who isn't linked to a person", async () => {
    const { controller, repos } = myController({ churchId: "c1", id: "u1", checkAccess: () => false });
    const result = (await controller.getMy(queryRequest({ query: {} }), res)) as JsonResult;
    assert.equal(result.status, 401);
    assert.equal(repos.formSubmission.loadForSubmitter.mock.callCount(), 0);
  });
});

describe("FormSubmissionController.save submittedBy", () => {
  it("records the signed-in member as the submitter, whatever the body says", async () => {
    const { controller, repos } = formSubmissionController({ au: { churchId: "c1", id: "u1", personId: "me", checkAccess: () => false } });
    await controller.save(saveRequest([{ formId: "f1", submittedBy: "someoneElse", answers: [] }]), res);
    assert.equal(repos.formSubmission.save.mock.calls[0].arguments[0].submittedBy, "me");
  });

  it("leaves an anonymous submission without a submitter", async () => {
    const { controller, repos } = formSubmissionController({ au: { checkAccess: () => false } });
    await controller.save(saveRequest([{ formId: "f1", submittedBy: "someoneElse", answers: [] }]), res);
    assert.equal(repos.formSubmission.save.mock.calls[0].arguments[0].submittedBy, null);
  });
});

// Production: one 500 "Cannot read properties of null (reading 'formId')" on GET /membership/formsubmissions/:id?include=form
// for a submission that no longer exists.
describe("FormSubmissionController.get missing submission", () => {
  it("answers 404 instead of appending a form to nothing", async () => {
    const { controller, repos } = formSubmissionController({ au: { churchId: "c1", checkAccess: () => true } });
    repos.form.load = mock.fn(async (): Promise<Form | null> => null);
    Object.assign(controller, { include: (req: IncludeRequest, item: string) => String(req.query?.include || "").split(",").includes(item) });
    const result = (await controller.get("missing", queryRequest({ query: { include: "form,questions,answers" } }), res)) as JsonResult;
    assert.equal(result.status, 404);
    assert.equal(repos.form.load.mock.callCount(), 0);
  });
});

describe("FormSubmissionController.save captcha", () => {
  beforeEach(() => { Object.assign(sharedEnv, { captchaEnforce: true, jwtSecret: "test-secret" }); });
  afterEach(() => { Object.assign(sharedEnv, { captchaEnforce: false, jwtSecret: undefined }); });

  it("refuses a signed-out submission without a captcha pass", async () => {
    const { controller, repos } = formSubmissionController({ au: { checkAccess: () => false } });
    const result = (await controller.save(saveRequest([{ formId: "f1" }]), res)) as JsonResult;
    assert.equal(result.status, 403);
    assert.equal(repos.formSubmission.save.mock.callCount(), 0);
  });

  it("refuses a pass issued for another church", async () => {
    const { controller, repos } = formSubmissionController({ au: { checkAccess: () => false } });
    const result = (await controller.save(saveRequest([{ formId: "f1", captchaPass: CaptchaPass.create("c2") } as FormSubmission]), res)) as JsonResult;
    assert.equal(result.status, 403);
    assert.equal(repos.formSubmission.save.mock.callCount(), 0);
  });

  it("accepts a signed-out submission with a valid pass and doesn't store the pass", async () => {
    const { controller, repos } = formSubmissionController({ au: { checkAccess: () => false } });
    await controller.save(saveRequest([{ formId: "f1", captchaPass: CaptchaPass.create("c1") } as FormSubmission]), res);
    assert.equal(repos.formSubmission.save.mock.callCount(), 1);
    assert.equal("captchaPass" in repos.formSubmission.save.mock.calls[0].arguments[0], false);
  });

  it("doesn't ask signed-in submitters for a pass", async () => {
    const { controller, repos } = formSubmissionController({ auChurchId: "c1", auId: "u1" });
    await controller.save(saveRequest([{ formId: "f1" }]), res);
    assert.equal(repos.formSubmission.save.mock.callCount(), 1);
  });
});

describe("FormSubmissionController.sendFollowUp", () => {
  const cases: [string, () => Promise<string | null>, string | undefined][] = [
    ["sends replies to the church's Support Contact", async () => "office@grace.example", "office@grace.example"],
    ["sets no reply address when the Support Contact is a link", async () => "grace.example/contact", undefined],
    ["still sends when the Support Contact can't be loaded", async () => { throw new Error("db down"); }, undefined]
  ];
  for (const [name, setting, replyTo] of cases) {
    it(`links to the church's site and ${name}`, async () => {
      const { controller, repos } = formSubmissionController();
      repos.church.loadById.mock.mockImplementation(async () => ({ id: "c1", name: "Grace Church", subDomain: "grace" }));
      loadSetting.mock.mockImplementation(setting);
      sendTransactional.mock.resetCalls();
      const reserve = mock.method(ChurchEmailLimiter, "reserve", async () => ["R1"]);
      const settle = mock.method(ChurchEmailLimiter, "settle", async () => {});
      try {
        await controller["sendFollowUp"]("c1", "donald@example.test", "Donald", "Thanks", "<p>Hi</p>", "");
      } finally { reserve.mock.restore(); settle.mock.restore(); }
      const args = sendTransactional.mock.calls[0].arguments;
      assert.deepEqual([args[2], args[3], args[7]], ["Grace Church", "https://grace.b1.church", replyTo]);
    });
  }
});
