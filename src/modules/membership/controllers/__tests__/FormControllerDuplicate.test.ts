import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";
import type { Form } from "../../models/index.js";

let getDbResult: unknown;
mock.module("../MembershipBaseController.js", { exports: { MembershipBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../helpers/index.js", { exports: { Permissions: { forms: { admin: "formsAdmin", edit: "formsEdit" } } } });
mock.module("../../db/index.js", { exports: { getDb: mock.fn(() => getDbResult) } });
let n = 0;
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: { shortId: () => "genQ" + (++n) } } });

const { FormController } = await import("../FormController.js");
const { QuestionRepo } = await import("../../repositories/QuestionRepo.js");

// Minimal in-memory stand-in for the questions table. Rows are stored exactly as they
// would be on disk, so `choices` is whatever string the repo wrote.
type QuestionRow = Record<string, unknown>;
interface FakeChain {
  selectAll: () => FakeChain;
  where: () => FakeChain;
  orderBy: () => FakeChain;
  execute: () => Promise<QuestionRow[]>;
}

function fakeDb(rows: QuestionRow[]) {
  const chainable = (execute: () => Promise<QuestionRow[]>) => {
    const chain: FakeChain = {
      selectAll: () => chain,
      where: () => chain,
      orderBy: () => chain,
      execute
    };
    return chain;
  };
  return {
    selectFrom: () => chainable(async () => rows.slice()),
    insertInto: () => ({ values: (v: QuestionRow) => ({ execute: async () => { rows.push({ ...v }); } }) })
  };
}

describe("FormController.duplicate choices round-trip (issue 1097)", () => {
  it("copies dropdown answer choices as an array, not a double-encoded string", async () => {
    const choices = ["Under 25", "25-34", "35-44"];
    const rows: QuestionRow[] = [
      {
        id: "q1",
        churchId: "c1",
        formId: "f1",
        parentId: null,
        title: "Age range",
        description: null,
        fieldType: "Select",
        placeholder: null,
        sort: 1,
        required: false,
        choices: JSON.stringify(choices),
        removed: 0
      }
    ];
    getDbResult = fakeDb(rows);

    const questionRepo = new QuestionRepo();
    const repos = {
      form: {
        load: mock.fn(async () => ({ id: "f1", churchId: "c1", name: "Connect Card", contentType: "form" })),
        save: mock.fn(async (f: Form) => ({ ...f, id: "f2" }))
      },
      question: questionRepo
    };

    const controller = new FormController();
    const au = { churchId: "c1", id: "u1", personId: "p1", checkAccess: () => true };
    Object.assign(controller, {
      repos,
      actionWrapper: (_req: express.Request, _res: express.Response, action: (user: typeof au) => unknown) => action(au),
      json: (obj: unknown, status: number) => ({ obj, status }),
      formAccess: mock.fn(async () => true)
    });

    await controller.duplicate("f1", {} as express.Request<{}, {}, null>, {} as express.Response);

    const copied = rows.find((r) => r.formId === "f2");
    assert.notEqual(copied, undefined);
    // Read the copy back the same way the public portal endpoint does.
    const model = questionRepo.convertToModel("c1", copied);
    assert.equal(Array.isArray(model.choices), true);
    assert.deepEqual(model.choices, choices);
  });

  it("points a copied question's condition at the copy of its trigger question", async () => {
    const rows: QuestionRow[] = [
      { id: "q1", churchId: "c1", formId: "f1", title: "Attending?", fieldType: "Yes/No", sort: 1, removed: 0, showIf: null },
      { id: "q2", churchId: "c1", formId: "f1", title: "Guests", fieldType: "Whole Number", sort: 2, removed: 0, showIf: JSON.stringify({ questionId: "q1", value: "True" }) }
    ];
    getDbResult = fakeDb(rows);

    const questionRepo = new QuestionRepo();
    const controller = new FormController();
    const au = { churchId: "c1", id: "u1", personId: "p1", checkAccess: () => true };
    Object.assign(controller, {
      repos: {
        form: { load: mock.fn(async () => ({ id: "f1", churchId: "c1", name: "RSVP" })), save: mock.fn(async (f: Form) => ({ ...f, id: "f2" })) },
        question: questionRepo
      },
      actionWrapper: (_req: express.Request, _res: express.Response, action: (user: typeof au) => unknown) => action(au),
      formAccess: mock.fn(async () => true)
    });

    await controller.duplicate("f1", {} as express.Request<{}, {}, null>, {} as express.Response);

    const [trigger, dependent] = rows.filter((r) => r.formId === "f2");
    assert.equal(trigger.showIf, null);
    assert.deepEqual(questionRepo.convertToModel("c1", dependent).showIf, { questionId: trigger.id, value: "True" });
  });
});
