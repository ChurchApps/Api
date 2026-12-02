import "reflect-metadata";
jest.mock("../../db/index", () => ({ getDb: jest.fn() }));
jest.mock("@churchapps/apihelper", () => ({ __esModule: true, DateHelper: { toMysqlDate: (d: unknown) => d }, UniqueIdHelper: { shortId: () => "gen_id" } }));

import { CompiledQuery, DummyDriver, Kysely, MysqlAdapter, MysqlIntrospector, MysqlQueryCompiler, QueryResult } from "kysely";
import type { ContentDatabase } from "../../db/DatabaseTypes.js";
import { SongRepo } from "../SongRepo";
import { SongDetailRepo } from "../SongDetailRepo";
import { Song } from "../../models/index.js";

const { getDb } = jest.requireMock("../../db/index");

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
  getDb.mockReturnValue(db);
  return queries;
}

const paramFor = (q: { sql: string; parameters: readonly unknown[] }, column: string) => {
  const idx = (q.sql.match(/`(\w+)` = \?/g) || []).findIndex((s) => s.includes(column));
  return q.parameters[idx];
};

// #1730: a church can put each of its songs in one optional category.
describe("SongRepo category", () => {
  it("writes the category on create, trimmed", async () => {
    const queries = capturingDb();
    await new SongRepo().save({ churchId: "C1", songDetailId: "SD1", name: "Amazing Grace", categoryName: "  Hymns " } as Song);
    expect(queries[0].sql).toMatch(/insert into `songs` \(.*`categoryName`/);
    expect(queries[0].parameters).toContain("Hymns");
  });

  it("writes the category on update", async () => {
    const queries = capturingDb();
    await new SongRepo().save({ id: "S1", churchId: "C1", songDetailId: "SD1", name: "Amazing Grace", categoryName: "Sunday" } as Song);
    expect(queries[0].sql).toMatch(/update `songs` set .*`categoryName` = \?/);
    expect(paramFor(queries[0], "categoryName")).toBe("Sunday");
  });

  it("leaves the category alone when an update does not send it", async () => {
    const queries = capturingDb();
    await new SongRepo().save({ id: "S1", churchId: "C1", songDetailId: "SD1", name: "Amazing Grace" });
    expect(queries[0].sql).not.toMatch(/categoryName/);
  });

  it("clears a blank category to null", async () => {
    const queries = capturingDb();
    await new SongRepo().save({ id: "S1", churchId: "C1", songDetailId: "SD1", name: "Amazing Grace", categoryName: "  " } as Song);
    expect(paramFor(queries[0], "categoryName")).toBeNull();
  });

  it("lists the church's categories, most used first", async () => {
    const queries = capturingDb([{ categoryName: "Sunday", total: 4 }, { categoryName: "Christmas", total: 1 }]);
    const result = await new SongRepo().loadCategories("C1");
    expect(result).toEqual(["Sunday", "Christmas"]);
    expect(queries[0].sql).toMatch(/from `songs`.*`churchId` = \?.*`categoryName` is not null.*group by `categoryName`/);
    expect(queries[0].parameters).toContain("C1");
  });
});

describe("SongDetailRepo category filter", () => {
  it("filters the church listing and count by category when one is passed", async () => {
    const queries = capturingDb([{ count: 2 }]);
    const repo = new SongDetailRepo();
    await repo.loadForChurch("C1", 20, 0, undefined, "Sunday");
    await repo.loadCountForChurch("C1", undefined, "Sunday");
    expect(queries[0].sql).toMatch(/`s`.`categoryName` = \?/);
    expect(queries[0].sql).toMatch(/`s`.`categoryName`/);
    expect(queries[0].parameters).toContain("Sunday");
    expect(queries[1].sql).toMatch(/`s`.`categoryName` = \?/);
    expect(queries[1].parameters).toContain("Sunday");
  });

  it("does not filter by category when none is passed", async () => {
    const queries = capturingDb([{ count: 2 }]);
    const repo = new SongDetailRepo();
    await repo.loadCountForChurch("C1");
    expect(queries[0].sql).not.toMatch(/categoryName/);
  });
});
