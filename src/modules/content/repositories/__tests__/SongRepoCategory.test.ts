import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { capturingDb } from "../../../../__tests__/capturingDb.js";
import type { ContentDatabase } from "../../db/DatabaseTypes.js";
import type { Song } from "../../models/index.js";

const getDb = mock.fn<(...args: unknown[]) => unknown>();
mock.module("../../db/index.js", { exports: { getDb } });
mock.module("@churchapps/apihelper", { exports: { DateHelper: { toMysqlDate: (d: unknown) => d }, UniqueIdHelper: { shortId: () => "gen_id" } } });

const { SongRepo } = await import("../SongRepo.js");
const { SongDetailRepo } = await import("../SongDetailRepo.js");

function captureQueries(rows: unknown[] = []) {
  const { db, queries } = capturingDb<ContentDatabase>(rows);
  getDb.mock.mockImplementation(() => db);
  return queries;
}

const paramFor = (q: { sql: string; parameters: readonly unknown[] }, column: string) => {
  const idx = (q.sql.match(/`(\w+)` = \?/g) || []).findIndex((s) => s.includes(column));
  return q.parameters[idx];
};

// #1730: a church can put each of its songs in one optional category.
describe("SongRepo category", () => {
  it("writes the category on create, trimmed", async () => {
    const queries = captureQueries();
    await new SongRepo().save({ churchId: "C1", songDetailId: "SD1", name: "Amazing Grace", categoryName: "  Hymns " } as Song);
    assert.match(queries[0].sql, /insert into `songs` \(.*`categoryName`/);
    assert.ok(queries[0].parameters.includes("Hymns"));
  });

  it("writes the category on update", async () => {
    const queries = captureQueries();
    await new SongRepo().save({ id: "S1", churchId: "C1", songDetailId: "SD1", name: "Amazing Grace", categoryName: "Sunday" } as Song);
    assert.match(queries[0].sql, /update `songs` set .*`categoryName` = \?/);
    assert.equal(paramFor(queries[0], "categoryName"), "Sunday");
  });

  it("leaves the category alone when an update does not send it", async () => {
    const queries = captureQueries();
    await new SongRepo().save({ id: "S1", churchId: "C1", songDetailId: "SD1", name: "Amazing Grace" });
    assert.doesNotMatch(queries[0].sql, /categoryName/);
  });

  it("clears a blank category to null", async () => {
    const queries = captureQueries();
    await new SongRepo().save({ id: "S1", churchId: "C1", songDetailId: "SD1", name: "Amazing Grace", categoryName: "  " } as Song);
    assert.equal(paramFor(queries[0], "categoryName"), null);
  });

  it("lists the church's categories, most used first", async () => {
    const queries = captureQueries([{ categoryName: "Sunday", total: 4 }, { categoryName: "Christmas", total: 1 }]);
    const result = await new SongRepo().loadCategories("C1");
    assert.deepEqual(result, ["Sunday", "Christmas"]);
    assert.match(queries[0].sql, /from `songs`.*`churchId` = \?.*`categoryName` is not null.*group by `categoryName`/);
    assert.ok(queries[0].parameters.includes("C1"));
  });
});

describe("SongDetailRepo category filter", () => {
  it("filters the church listing and count by category when one is passed", async () => {
    const queries = captureQueries([{ count: 2 }]);
    const repo = new SongDetailRepo();
    await repo.loadForChurch("C1", 20, 0, undefined, "Sunday");
    await repo.loadCountForChurch("C1", undefined, "Sunday");
    assert.match(queries[0].sql, /`s`.`categoryName` = \?/);
    assert.match(queries[0].sql, /`s`.`categoryName`/);
    assert.ok(queries[0].parameters.includes("Sunday"));
    assert.match(queries[1].sql, /`s`.`categoryName` = \?/);
    assert.ok(queries[1].parameters.includes("Sunday"));
  });

  it("does not filter by category when none is passed", async () => {
    const queries = captureQueries([{ count: 2 }]);
    const repo = new SongDetailRepo();
    await repo.loadCountForChurch("C1");
    assert.doesNotMatch(queries[0].sql, /categoryName/);
  });
});
