import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { capturingDb } from "../../../../__tests__/capturingDb.js";
import type { ContentDatabase } from "../../db/DatabaseTypes.js";

const getDb = mock.fn<(...args: unknown[]) => unknown>();
mock.module("../../db/index.js", { exports: { getDb } });
mock.module("@churchapps/apihelper", { exports: { DateHelper: undefined, UniqueIdHelper: { shortId: () => "gen_id" } } });

const { RoomRepo } = await import("../RoomRepo.js");
const { ResourceRepo } = await import("../ResourceRepo.js");

const missingValues: (undefined | null)[] = [undefined, null];
for (const [name, makeRepo, field] of [
  ["RoomRepo", () => new RoomRepo(), "approvalGroupId"],
  ["ResourceRepo", () => new ResourceRepo(), "approvalGroupId"],
  ["ResourceRepo", () => new ResourceRepo(), "quantity"]
] as const) {
  describe(`${name}.save clearing ${field}`, () => {
    for (const value of missingValues) {
      it(`writes ${field} = NULL when it is ${value}`, async () => {
        const { db, queries } = capturingDb<ContentDatabase>();
        getDb.mock.mockImplementation(() => db);
        await makeRepo().save({ id: "item1", churchId: "church1", name: "Main Hall", [field]: value });
        assert.equal(queries.length, 1);
        const columns = [...queries[0].sql.matchAll(/`(\w+)` = \?/g)].map(match => match[1]);
        assert.ok(columns.includes(field));
        assert.equal(queries[0].parameters[columns.indexOf(field)], null);
      });
    }
  });
}
