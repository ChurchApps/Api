import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { DummyDriver, Kysely, MysqlAdapter, MysqlIntrospector, MysqlQueryCompiler, type CompiledQuery } from "kysely";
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
    const { db, queries } = capturingDb();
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

function capturingDb(rows: unknown[] = []) {
  const queries: { sql: string; parameters: readonly unknown[] }[] = [];
  const driver = new DummyDriver();
  driver.acquireConnection = async () => ({
    executeQuery: async <R>(q: CompiledQuery) => {
      queries.push({ sql: q.sql, parameters: q.parameters });
      return { rows: rows as R[] };
    },
    streamQuery: async function* () {}
  });
  const db = new Kysely<MembershipDatabase>({
    dialect: {
      createAdapter: () => new MysqlAdapter(),
      createDriver: () => driver,
      createIntrospector: (k) => new MysqlIntrospector(k),
      createQueryCompiler: () => new MysqlQueryCompiler()
    }
  });
  return { db, queries };
}
