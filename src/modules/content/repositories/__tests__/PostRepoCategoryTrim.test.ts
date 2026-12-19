import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { CompiledQuery, DummyDriver, Kysely, MysqlAdapter, MysqlIntrospector, MysqlQueryCompiler, QueryResult } from "kysely";
import type { ContentDatabase } from "../../db/DatabaseTypes.js";

const getDb = mock.fn<(...args: unknown[]) => unknown>();
mock.module("../../db/index.js", { exports: { getDb } });
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: { shortId: () => "gen_id" } } });

const { PostRepo } = await import("../PostRepo.js");

function capturingDb(rows: unknown[] = []) {
  const queries: { sql: string; parameters: readonly unknown[] }[] = [];
  const driver = new DummyDriver();
  driver.acquireConnection = async () => ({
    executeQuery: async <R>(q: CompiledQuery): Promise<QueryResult<R>> => {
      queries.push({ sql: q.sql, parameters: q.parameters });
      return { rows: rows as R[] };
    },
    streamQuery: async function* () {}
  });
  const db = new Kysely<ContentDatabase>({
    dialect: {
      createAdapter: () => new MysqlAdapter(),
      createDriver: () => driver,
      createIntrospector: (k) => new MysqlIntrospector(k),
      createQueryCompiler: () => new MysqlQueryCompiler()
    }
  });
  getDb.mock.mockImplementation(() => db);
  return queries;
}

// A blog category typed with a stray space ("Christmas ") is offered as-is in B1 Admin's
// "Show News on Home" category list, but B1App asks for it trimmed, so nothing matched.
describe("post categories ignore stray spaces", () => {
  it("saves the category trimmed on create and update", async () => {
    let queries = capturingDb();
    await new PostRepo().save({ churchId: "C1", title: "Hello", category: "  Christmas " });
    assert.ok(queries[0].parameters.includes("Christmas"));
    assert.ok(!queries[0].parameters.includes("  Christmas "));

    queries = capturingDb();
    await new PostRepo().save({ id: "P1", churchId: "C1", title: "Hello", category: "Christmas " });
    assert.ok(queries[0].parameters.includes("Christmas"));
    assert.ok(!queries[0].parameters.includes("Christmas "));
  });

  it("matches posts already saved with spaces when filtering by category", async () => {
    const queries = capturingDb();
    await new PostRepo().loadPublished("C1", { categories: [" Christmas "] });
    assert.match(queries[0].sql, /trim\(`?category`?\) = \?/i);
    assert.ok(queries[0].parameters.includes("Christmas"));
  });

  it("filters on several categories at once, trimmed, ignoring blanks", async () => {
    const queries = capturingDb();
    await new PostRepo().loadPublished("C1", { categories: [" Christmas ", "Easter", ""] });
    assert.match(queries[0].sql, /trim\(`?category`?\) in \(\?, \?\)/i);
    assert.ok(queries[0].parameters.includes("Christmas"));
    assert.ok(queries[0].parameters.includes("Easter"));
    assert.ok(!queries[0].parameters.includes(""));
  });

  it("lists each category once, trimmed", async () => {
    capturingDb([{ category: " Easter" }, { category: "Christmas" }, { category: "Christmas " }, { category: "  " }]);
    const categories = await new PostRepo().loadPublishedCategories("C1");
    assert.deepEqual(categories, ["Christmas", "Easter"]);
  });
});
