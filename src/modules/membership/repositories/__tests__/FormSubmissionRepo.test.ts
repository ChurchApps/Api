import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { capturingDb } from "../../../../__tests__/capturingDb.js";
import { assertContainsEqual } from "../../../../__tests__/assertHelpers.js";
import type { MembershipDatabase } from "../../db/DatabaseTypes.js";

const getDb = mock.fn((): unknown => undefined);
mock.module("../../db/index.js", { exports: { getDb } });
mock.module("../../helpers/index.js", { exports: { DateHelper: { toMysqlDate: (d: unknown) => d } } });
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: { shortId: () => "gen" } } });

const { FormSubmissionRepo } = await import("../FormSubmissionRepo.js");

// Issue #1356: an admin's "Change person" sets contentType/contentId but keeps submittedBy, so My Forms must match both.
describe("FormSubmissionRepo.loadForSubmitter", () => {
  it("also returns submissions an admin assigned to the person", async () => {
    const { db, queries } = capturingDb<MembershipDatabase>();
    getDb.mock.mockImplementation(() => (db));

    await new FormSubmissionRepo().loadForSubmitter("ch1", "PER1");

    const { sql, parameters } = queries[0];
    assert.match(sql, /`fs`\.`submittedBy` = \? or \(`fs`\.`contentType` = \? and `fs`\.`contentId` = \?\)/);
    // toEqual(expect.arrayContaining([...]))
    for (const p of ["ch1", "PER1", "person", "form"]) assertContainsEqual(parameters, p);
    assert.equal((parameters.filter((p) => p === "PER1")).length, 2);
    assert.match(sql, /`f`\.`contentType` = \?/);
  });
});

describe("group response queries", () => {
  it("keeps church, event and form scopes and the existing sort order", async () => {
    const { db, queries } = capturingDb<MembershipDatabase>();
    getDb.mock.mockImplementation(() => db);
    const { QuestionRepo } = await import("../QuestionRepo.js");
    const submissions = new FormSubmissionRepo();
    const questions = new QuestionRepo();

    await submissions.loadForContentIds("c1", "event", ["e1", "e2"]);
    await submissions.loadByFormIds("c1", ["f1", "f2"]);
    await questions.loadForForms("c1", ["f1", "f2"]);

    assert.equal(queries.length, 3);
    for (const { sql } of queries) assert.match(sql, /`churchId` = \?/);
    assert.match(queries[0].sql, /`contentType` = \? and `contentId` in \(\?, \?\)/);
    assert.deepEqual(queries[0].parameters, ["c1", "event", "e1", "e2"]);
    assert.match(queries[1].sql, /`formId` in \(\?, \?\) order by `submissionDate` desc/);
    assert.deepEqual(queries[1].parameters, ["c1", "f1", "f2"]);
    assert.match(queries[2].sql, /`removed` = \? and `formId` in \(\?, \?\) order by `sort`/);
    assert.deepEqual(queries[2].parameters, ["c1", false, "f1", "f2"]);
  });

  it("skips empty lookups", async () => {
    const { db, queries } = capturingDb<MembershipDatabase>();
    getDb.mock.mockImplementation(() => db);
    const { QuestionRepo } = await import("../QuestionRepo.js");
    const submissions = new FormSubmissionRepo();
    assert.deepEqual(await submissions.loadForContentIds("c1", "event", []), []);
    assert.deepEqual(await submissions.loadByFormIds("c1", []), []);
    assert.deepEqual(await new QuestionRepo().loadForForms("c1", []), []);
    assert.equal(queries.length, 0);
  });
});
