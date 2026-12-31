import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type express from "express";
import type { Answer, Form, FormSubmission, Question } from "../../models/index.js";


mock.module("../MembershipBaseController.js", { exports: { MembershipBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../helpers/index.js", {
  exports: {
    Permissions: { forms: { admin: "formsAdmin", edit: "formsEdit" } },
    Environment: { b1AdminRoot: "http://b1" },
    ConversationalFormHelper: { extractContact: mock.fn(), findOrCreatePerson: mock.fn(), applyTokens: mock.fn(), answersTable: mock.fn() },
    UserChurchHelper: { createForGroupMember: mock.fn() }
  }
});
mock.module("../../../../shared/webhooks/index.js", { exports: { WebhookDispatcher: { emit: mock.fn() } } });
mock.module("../../../../shared/helpers/TransactionalEmailHelper.js", { exports: { TransactionalEmailHelper: { sendTransactional: mock.fn(), fromAddress: () => "x" } } });
mock.module("../../../../shared/helpers/NotificationService.js", { exports: { NotificationService: { createNotifications: mock.fn() } } });
const sharedEnv: { captchaEnforce: boolean; jwtSecret: string } = { captchaEnforce: false, jwtSecret: "secret" };
mock.module("../../../../shared/helpers/Environment.js", { exports: { Environment: sharedEnv } });
const gateway = {
  loadEvent: mock.fn(async (): Promise<unknown> => null),
  getFormUploadUrl: mock.fn(async (): Promise<unknown> => ({ url: "https://upload.dropbox", fields: {}, key: "k" })),
  verifyFormUpload: mock.fn(async (): Promise<unknown> => ({ provider: "dropbox", externalId: "ext1", size: 2048 })),
  saveFormFile: mock.fn(async () => {}),
  getFormFileUrl: mock.fn(async (): Promise<string | null> => "https://open/ext1"),
  deleteFormFiles: mock.fn(async () => {}),
  consumeFormUploadRate: mock.fn(async () => true)
};
mock.module("../../../../shared/modules/index.js", { exports: { getMembershipModuleGateway: () => ({}), getContentModuleGateway: () => gateway } });

const { FormSubmissionController } = await import("../FormSubmissionController.js");

type TestUser = { churchId?: string; id?: string; personId?: string; checkAccess: (p?: string) => boolean };
type JsonResult = { obj: { error?: string; url?: string }; status: number };
const TOKEN = "0123456789abcdef0123456789abcdef";
const res = {} as express.Response;
const questions: Question[] = [{ id: "q1", fieldType: "Textbox", title: "Name" }, { id: "q2", fieldType: "File Upload", title: "Blue Card" }];

function makeController(opts: { au?: TestUser; formAccessOk?: boolean; existingAnswers?: Answer[]; existingSubmission?: FormSubmission } = {}) {
  const form: Form = { id: "f1", churchId: "c1", name: "Kids Volunteer", restricted: false };
  const repos = {
    form: { access: mock.fn(async () => form), convertToModel: (_c: string, d: Form) => d },
    formSubmission: { save: mock.fn(async (s: FormSubmission) => ({ ...s, id: s.id || "sub1" })), load: mock.fn(async () => opts.existingSubmission ?? null), delete: mock.fn(async () => {}), convertToModel: (_c: string, d: FormSubmission) => d },
    answer: { save: mock.fn(async (a: Answer) => a), loadForFormSubmission: mock.fn(async () => opts.existingAnswers ?? []), deleteForSubmission: mock.fn(async () => {}) },
    question: { loadForForm: mock.fn(async () => questions), convertAllToModel: (_c: string, r: Question[]) => r },
    memberPermission: { loadByEmailNotification: mock.fn(async (): Promise<unknown[]> => []) },
    church: { loadById: mock.fn(async () => ({ id: "c1", name: "Grace" })) },
    person: { loadByIds: mock.fn(async (): Promise<unknown[]> => []) }
  };
  const au: TestUser = opts.au ?? { checkAccess: () => false };
  const controller = new FormSubmissionController();
  Object.assign(controller, {
    repos,
    actionWrapper: (_req: express.Request, _res: express.Response, action: (u: TestUser) => unknown) => action(au),
    formAccess: mock.fn(async () => opts.formAccessOk ?? false),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return { controller, repos };
}

const uploadReq = (body: Record<string, unknown>) => ({ body: { formId: "f1", questionId: "q2", fileName: "Blue Card.pdf", mimeType: "application/pdf", size: 2048, ...body }, headers: { origin: "https://grace.b1.church" } }) as unknown as express.Request<{}, {}, never>;
const saveReq = (body: unknown[]) => ({ body }) as express.Request<{}, {}, FormSubmission[]>;

beforeEach(() => {
  sharedEnv.captchaEnforce = false;
  for (const fn of Object.values(gateway)) fn.mock.resetCalls();
  gateway.getFormUploadUrl.mock.mockImplementation(async () => ({ url: "https://upload.dropbox", fields: {}, key: "k" }));
  gateway.verifyFormUpload.mock.mockImplementation(async () => ({ provider: "dropbox", externalId: "ext1", size: 2048 }));
  gateway.consumeFormUploadRate.mock.mockImplementation(async () => true);
});

describe("FormSubmissionController.uploadUrl", () => {
  it("refuses a signed-out caller without a captcha pass when enforcement is on", async () => {
    sharedEnv.captchaEnforce = true;
    const result = (await makeController().controller.uploadUrl(uploadReq({}), res)) as JsonResult;
    assert.equal(result.status, 403);
    assert.equal(gateway.getFormUploadUrl.mock.callCount(), 0);
  });

  it("refuses a question that is not a File Upload", async () => {
    const result = (await makeController().controller.uploadUrl(uploadReq({ questionId: "q1" }), res)) as JsonResult;
    assert.equal(result.obj.error, "invalid_question");
  });

  it("refuses other file types", async () => {
    const result = (await makeController().controller.uploadUrl(uploadReq({ fileName: "notes.docx", mimeType: "application/msword" }), res)) as JsonResult;
    assert.equal(result.obj.error, "unsupported_file_type");
  });

  it("refuses files over 10 MB", async () => {
    const result = (await makeController().controller.uploadUrl(uploadReq({ size: 10485761 }), res)) as JsonResult;
    assert.equal(result.obj.error, "file_too_large");
  });

  it("says storage is not connected when the church has no Drive, Dropbox or OneDrive", async () => {
    gateway.getFormUploadUrl.mock.mockImplementationOnce(async () => null);
    const result = (await makeController().controller.uploadUrl(uploadReq({}), res)) as JsonResult;
    assert.equal(result.obj.error, "storage_not_connected");
  });

  it("rate-limits signed-out callers", async () => {
    gateway.consumeFormUploadRate.mock.mockImplementationOnce(async () => false);
    const result = (await makeController().controller.uploadUrl(uploadReq({}), res)) as JsonResult;
    assert.equal(result.status, 429);
  });

  it("rate-limits signed-in callers from another church", async () => {
    gateway.consumeFormUploadRate.mock.mockImplementationOnce(async () => false);
    const au: TestUser = { id: "u9", churchId: "c9", personId: "p9", checkAccess: () => false };
    const result = (await makeController({ au }).controller.uploadUrl(uploadReq({}), res)) as JsonResult;
    assert.equal(result.status, 429);
    assert.equal(gateway.getFormUploadUrl.mock.callCount(), 0);
  });

  it("does not count uploads by signed-in members of the form's church", async () => {
    const au: TestUser = { id: "u1", churchId: "c1", personId: "p1", checkAccess: () => false };
    const result = (await makeController({ au }).controller.uploadUrl(uploadReq({}), res)) as { uploadToken: string };
    assert.match(result.uploadToken, /^[a-f0-9]{32}$/);
    assert.equal(gateway.consumeFormUploadRate.mock.callCount(), 0);
  });

  it("hands out an upload link into the per-question key", async () => {
    const result = (await makeController().controller.uploadUrl(uploadReq({}), res)) as { upload: unknown; uploadToken: string; fileName: string };
    assert.match(result.uploadToken, /^[a-f0-9]{32}$/);
    assert.equal(result.fileName, "Blue Card.pdf");
    const [churchId, key, mimeType, size, origin] = gateway.getFormUploadUrl.mock.calls[0].arguments as unknown as [string, string, string, number, string];
    assert.deepEqual([churchId, key, mimeType, size, origin], ["c1", "/c1/files/formSubmission/f1/q2/" + result.uploadToken + "/Blue Card.pdf", "application/pdf", 2048, "https://grace.b1.church"]);
  });
});

describe("FormSubmissionController.save file answers", () => {
  it("saves nothing when the upload cannot be found", async () => {
    gateway.verifyFormUpload.mock.mockImplementationOnce(async () => ({ error: "file_not_found" }));
    const { controller, repos } = makeController();
    const result = (await controller.save(saveReq([{ formId: "f1", answers: [{ questionId: "q2", value: "Blue Card.pdf", uploadToken: TOKEN }] }]), res)) as { error?: string }[];
    assert.deepEqual(result, [{ error: "file_not_found" }]);
    assert.equal(repos.formSubmission.save.mock.callCount(), 0);
    assert.equal(gateway.saveFormFile.mock.callCount(), 0);
  });

  it("records a verified upload and stores the file name as the answer", async () => {
    const { controller, repos } = makeController();
    await controller.save(saveReq([{ formId: "f1", answers: [{ questionId: "q1", value: "Donald Clark" }, { questionId: "q2", value: "Blue Card.pdf", uploadToken: TOKEN }] }]), res);
    const key = "/c1/files/formSubmission/f1/q2/" + TOKEN + "/Blue Card.pdf";
    assert.deepEqual(gateway.verifyFormUpload.mock.calls[0].arguments, ["c1", key, "Blue Card.pdf"]);
    assert.deepEqual(gateway.saveFormFile.mock.calls[0].arguments, ["c1", "sub1", key, "Blue Card.pdf", { provider: "dropbox", externalId: "ext1", size: 2048 }]);
    const saved = repos.answer.save.mock.calls.map((c) => c.arguments[0] as Answer & { uploadToken?: string });
    const fileAnswer = saved.find((a) => a.questionId === "q2");
    assert.equal(fileAnswer.value, "Blue Card.pdf");
    assert.equal("uploadToken" in fileAnswer, false);
  });

  it("drops a bare file name on a new submission", async () => {
    const { controller, repos } = makeController();
    await controller.save(saveReq([{ formId: "f1", answers: [{ questionId: "q2", value: "someone-elses.pdf" }] }]), res);
    assert.equal(repos.answer.save.mock.callCount(), 0);
    assert.equal(gateway.verifyFormUpload.mock.callCount(), 0);
  });

  it("keeps the stored file answer when a manager edits without a new file", async () => {
    const { controller, repos } = makeController({ au: { churchId: "c1", id: "u1", personId: "p1", checkAccess: () => true }, formAccessOk: true, existingSubmission: { id: "sub1", formId: "f1", churchId: "c1" }, existingAnswers: [{ id: "a2", questionId: "q2", value: "Blue Card.pdf" }] });
    await controller.save(saveReq([{ id: "sub1", formId: "f1", answers: [{ id: "a2", questionId: "q2", value: "renamed.pdf" }] }]), res);
    assert.equal((repos.answer.save.mock.calls[0].arguments[0] as Answer).value, "Blue Card.pdf");
    assert.equal(gateway.deleteFormFiles.mock.callCount(), 0);
  });

  it("replaces the old file when a manager uploads a new one", async () => {
    const { controller } = makeController({ au: { churchId: "c1", id: "u1", personId: "p1", checkAccess: () => true }, formAccessOk: true, existingSubmission: { id: "sub1", formId: "f1", churchId: "c1" }, existingAnswers: [{ id: "a2", questionId: "q2", value: "old.pdf" }] });
    await controller.save(saveReq([{ id: "sub1", formId: "f1", answers: [{ id: "a2", questionId: "q2", value: "new.pdf", uploadToken: TOKEN }] }]), res);
    assert.deepEqual(gateway.deleteFormFiles.mock.calls[0].arguments, ["c1", "sub1", "q2"]);
    assert.equal(gateway.saveFormFile.mock.callCount(), 1);
  });
});

describe("FormSubmissionController.fileLink", () => {
  const req = { query: {} } as express.Request<{}, {}, null>;

  it("refuses staff who do not manage the form", async () => {
    const { controller } = makeController({ au: { churchId: "c1", id: "u1", checkAccess: () => false }, existingSubmission: { id: "sub1", formId: "f1", churchId: "c1" } });
    const result = (await controller.fileLink("sub1", "q2", req, res)) as JsonResult;
    assert.equal(result.status, 401);
    assert.equal(gateway.getFormFileUrl.mock.callCount(), 0);
  });

  it("returns a link for a form manager", async () => {
    const { controller } = makeController({ au: { churchId: "c1", id: "u1", checkAccess: () => false }, formAccessOk: true, existingSubmission: { id: "sub1", formId: "f1", churchId: "c1" } });
    assert.deepEqual(await controller.fileLink("sub1", "q2", req, res), { url: "https://open/ext1" });
  });
});

describe("FormSubmissionController.delete", () => {
  it("removes the submission's files", async () => {
    const { controller } = makeController({ au: { churchId: "c1", id: "u1", checkAccess: () => true } });
    mock.timers.enable({ apis: ["setTimeout"] });
    const done = controller.delete("sub1", { query: {} } as express.Request<{}, {}, null>, res);
    await new Promise((r) => setImmediate(r));
    mock.timers.tick(600);
    await done;
    mock.timers.reset();
    assert.deepEqual(gateway.deleteFormFiles.mock.calls[0].arguments, ["c1", "sub1"]);
  });
});
