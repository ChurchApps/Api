import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { capturingDb } from "../../../../__tests__/capturingDb.js";
import type { ContentDatabase } from "../../db/DatabaseTypes.js";

const getDb = mock.fn<(...args: unknown[]) => unknown>();
mock.module("../../db/index.js", { exports: { getDb } });
mock.module("@churchapps/apihelper", { exports: { DateHelper: {}, UniqueIdHelper: { shortId: () => "gen_id" } } });

const { RoomRepo } = await import("../RoomRepo.js");
const { ResourceRepo } = await import("../ResourceRepo.js");

function captureQueries(rows: unknown[] = []) {
  const { db, queries } = capturingDb<ContentDatabase>(rows);
  getDb.mock.mockImplementation(() => db);
  return queries;
}

// #1650: rooms and resources carry an optional category that groups them in the booking pickers.
for (const [table, makeRepo] of [
  ["rooms", () => new RoomRepo()],
  ["resources", () => new ResourceRepo()]
] as const) {
  describe(`${table} category`, () => {
    it("writes the category on create, trimmed", async () => {
      const queries = captureQueries();
      await makeRepo().save({ churchId: "C1", name: "Chapel", categoryName: "  Main Building " });
      assert.match(queries[0].sql, new RegExp("insert into `" + table + "` \\(.*`categoryName`"));
      assert.ok(queries[0].parameters.includes("Main Building"));
    });

    it("writes the category on update", async () => {
      const queries = captureQueries();
      await makeRepo().save({ id: "R1", churchId: "C1", name: "Chapel", categoryName: "AV" });
      assert.match(queries[0].sql, new RegExp("update `" + table + "` set .*`categoryName` = \\?"));
      assert.ok(queries[0].parameters.includes("AV"));
    });

    it("stores a blank category as null so the item stays uncategorized", async () => {
      const queries = captureQueries();
      await makeRepo().save({ id: "R1", churchId: "C1", name: "Chapel", categoryName: "  " });
      assert.match(queries[0].sql, /`categoryName` = \?/);
      const idx = (queries[0].sql.match(/`(\w+)` = \?/g) || []).findIndex((s) => s.includes("categoryName"));
      assert.equal(queries[0].parameters[idx], null);
    });
  });
}
