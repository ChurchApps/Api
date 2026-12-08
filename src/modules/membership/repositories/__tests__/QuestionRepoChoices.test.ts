import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";

mock.module("../../db/index.js", { exports: { getDb: mock.fn() } });
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: { shortId: () => "gen" } } });

const { QuestionRepo } = await import("../QuestionRepo.js");

// Issue 1135: forms copied before the #1097 duplicate fix stored choices JSON-encoded twice.
// One JSON.parse returned a string, and Forms > Submissions crashed calling forEach on it.
describe("QuestionRepo choices (issue 1135)", () => {
  const repo = new QuestionRepo();
  const choices = [{ value: "Yes", text: "Yes" }, { value: "No", text: "No" }];
  const row = (raw: string | null) => ({ id: "q1", churchId: "c1", formId: "f1", fieldType: "Multiple Choice", choices: raw });

  it("parses normally encoded choices", () => {
    assert.deepEqual(repo.convertToModel("c1", row(JSON.stringify(choices)))?.choices, choices);
  });

  it("unwraps choices that were JSON-encoded twice", () => {
    assert.deepEqual(repo.convertToModel("c1", row(JSON.stringify(JSON.stringify(choices))))?.choices, choices);
  });

  it("returns an empty array for raw text or non-array JSON", () => {
    assert.deepEqual(repo.convertToModel("c1", row("Yes,No"))?.choices, []);
    assert.deepEqual(repo.convertToModel("c1", row(JSON.stringify("Yes,No")))?.choices, []);
    assert.deepEqual(repo.convertToModel("c1", row(JSON.stringify({ a: 1 })))?.choices, []);
  });

  it("leaves missing choices unset so Yes/No questions keep their defaults", () => {
    assert.equal(repo.convertToModel("c1", row(null))?.choices, null);
    assert.equal(repo.convertToModel("c1", row("null"))?.choices, null);
  });
});
