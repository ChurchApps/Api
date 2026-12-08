import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";
import { assertCalledWith } from "../../../../__tests__/assertHelpers.js";
mock.module("../MembershipBaseController.js", { exports: { MembershipBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../models/index.js", { exports: {} });

const { QuestionController } = await import("../QuestionController.js");

const req = {} as express.Request<{}, {}, null>;
const res = {} as express.Response;

function questionController() {
  const repos = {
    question: {
      load: mock.fn(async () => ({ id: "q2", formId: "f1", sort: 2 })),
      moveQuestionUp: mock.fn(async (): Promise<void> => undefined),
      moveQuestionDown: mock.fn(async (): Promise<void> => undefined)
    }
  };
  const au = { churchId: "c1", id: "u1" };
  const controller = new QuestionController();
  Object.assign(controller, {
    repos,
    actionWrapper: (_req: express.Request, _res: express.Response, action: (user: typeof au) => unknown) => action(au),
    formAccess: mock.fn(async () => true)
  });
  return { controller, repos };
}

// Issue 1254: the sort routes returned undefined, so inversify never sent a response and
// each reorder hung until it timed out ("Something went wrong" about a minute later).
describe("QuestionController sort routes (issue 1254)", () => {
  it("responds after moving a question up", async () => {
    const { controller, repos } = questionController();
    const result = await controller.moveQuestionUp("q2", req, res);
    assertCalledWith(repos.question.moveQuestionUp, "c1", "q2");
    assert.notEqual(result, undefined);
  });

  it("responds after moving a question down", async () => {
    const { controller, repos } = questionController();
    const result = await controller.moveQuestionDown("q2", req, res);
    assertCalledWith(repos.question.moveQuestionDown, "c1", "q2");
    assert.notEqual(result, undefined);
  });
});
