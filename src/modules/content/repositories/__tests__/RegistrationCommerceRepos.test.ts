import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { capturingDb } from "../../../../__tests__/capturingDb.js";
import type { ContentDatabase } from "../../db/DatabaseTypes.js";

const getDb = mock.fn<() => unknown>();
mock.module("../../db/index.js", { exports: { getDb } });
const { RegistrationRepo } = await import("../RegistrationRepo.js");
const { RegistrationMemberRepo } = await import("../RegistrationMemberRepo.js");
const { RegistrationSelectionChoiceRepo } = await import("../RegistrationSelectionChoiceRepo.js");

function captureQueries() {
  const { db, queries } = capturingDb<ContentDatabase>();
  getDb.mock.mockImplementation(() => db);
  return queries;
}

describe("registration queries", () => {
  it("checks the type and inserts the attendee in one church-scoped statement", async () => {
    const queries = captureQueries();
    const ok = await new RegistrationMemberRepo().atomicInsertWithTypeCapacity({ churchId: "c1", registrationId: "r1", registrationTypeId: "t1" }, 2);
    assert.equal(ok, false);
    assert.equal(queries.length, 1);
    assert.match(queries[0].sql, /INSERT INTO registrationMembers.*COUNT\(\*\).*m\.churchId=\?/s);
    assert.deepEqual(queries[0].parameters.slice(-3), ["c1", "t1", 2]);
  });

  it("inserts directly when the type has no capacity limit", async () => {
    const queries = captureQueries();
    const ok = await new RegistrationMemberRepo().atomicInsertWithTypeCapacity({ churchId: "c1", registrationId: "r1", registrationTypeId: "t1" }, null);
    assert.equal(ok, true);
    assert.equal(queries.length, 1);
    assert.match(queries[0].sql, /^insert into .* values /i);
  });

  it("checks total quantity and inserts the choice in one church-scoped statement", async () => {
    const queries = captureQueries();
    const ok = await new RegistrationSelectionChoiceRepo().atomicInsertWithCapacityCheck({ churchId: "c1", registrationId: "r1", selectionId: "s1", quantity: 3 }, 50);
    assert.equal(ok, false);
    assert.equal(queries.length, 1);
    assert.match(queries[0].sql, /INSERT INTO registrationSelectionChoices.*SUM\(c\.quantity\).*c\.churchId=\?/s);
    assert.deepEqual(queries[0].parameters.slice(-4), ["c1", "s1", 3, 50]);
  });

  it("skips the query when there is nobody to check", async () => {
    getDb.mock.resetCalls();
    assert.deepEqual(await new RegistrationRepo().loadRegisteredPersonIds("c1", "e1", []), []);
    assert.equal(getDb.mock.callCount(), 0);
  });

  it("loads registrants and attendees together", async () => {
    const queries = captureQueries();
    await new RegistrationRepo().loadRegisteredPersonIds("c1", "e1", ["p1", "p2"], "r1");
    assert.equal(queries.length, 1);
    assert.match(queries[0].sql, /union all/i);
  });
});
