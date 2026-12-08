import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";

const getDb = mock.fn((): unknown => undefined);
mock.module("../../db/index.js", { exports: { getDb } });
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: { shortId: () => "gen" } } });

const { QuestionRepo } = await import("../QuestionRepo.js");

describe("QuestionRepo showIf", () => {
  const repo = new QuestionRepo();
  const row = (raw: string | null) => ({ id: "q2", churchId: "c1", formId: "f1", fieldType: "Textbox", showIf: raw });

  it("parses a stored condition", () => {
    assert.deepEqual(repo.convertToModel("c1", row(JSON.stringify({ questionId: "q1", value: "Yes" })))?.showIf, { questionId: "q1", value: "Yes" });
  });

  it("returns null for no condition, malformed JSON or a condition without a question", () => {
    assert.equal(repo.convertToModel("c1", row(null))?.showIf, null);
    assert.equal(repo.convertToModel("c1", row("{bad"))?.showIf, null);
    assert.equal(repo.convertToModel("c1", row(JSON.stringify({ value: "Yes" })))?.showIf, null);
  });

  it("stores a condition as JSON and clears it when no question is picked", async () => {
    const values: { showIf?: string | null }[] = [];
    getDb.mock.mockImplementation(() => ({ insertInto: () => ({ values: (v: { showIf?: string | null }) => ({ execute: async () => { values.push(v); } }) }) }));
    await repo.save({ churchId: "c1", formId: "f1", title: "Guests", showIf: { questionId: "q1" } });
    await repo.save({ churchId: "c1", formId: "f1", title: "Notes", showIf: { questionId: "", value: "x" } });
    assert.deepEqual(JSON.parse(values[0].showIf), { questionId: "q1", value: "" });
    assert.equal(values[1].showIf, null);
  });
});
