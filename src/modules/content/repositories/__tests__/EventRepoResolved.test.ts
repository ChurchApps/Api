import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { CompiledQuery, DummyDriver, Kysely, MysqlAdapter, MysqlIntrospector, MysqlQueryCompiler } from "kysely";
import type { ContentDatabase } from "../../db/DatabaseTypes.js";

const getDb = mock.fn<(...args: unknown[]) => unknown>();
mock.module("../../db/index.js", { exports: { getDb } });
mock.module("@churchapps/apihelper", { exports: { DateHelper: { toMysqlDate: (d: Date) => d.toISOString().slice(0, 19).replace("T", " ") }, UniqueIdHelper: { shortId: () => "gen_id" } } });

const { EventRepo } = await import("../EventRepo.js");
type EventRepo = InstanceType<typeof EventRepo>;

function capturingDb() {
  const queries: { sql: string; parameters: readonly unknown[] }[] = [];
  const driver = new DummyDriver();
  driver.acquireConnection = async () => ({
    executeQuery: async (q: CompiledQuery) => {
      queries.push({ sql: q.sql, parameters: q.parameters });
      return { rows: [] };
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
  return { db, queries };
}

const run = async (fn: (repo: EventRepo) => Promise<unknown>) => {
  const { db, queries } = capturingDb();
  getDb.mock.mockImplementation(() => db);
  await fn(new EventRepo());
  assert.equal(queries.length, 1);
  return queries[0].sql.replace(/\s+/g, " ");
};

// #1488: approvals history lists decided requests, never pending ones.
describe("EventRepo.loadResolved", () => {
  it("returns approved and rejected event requests, newest first", async () => {
    const q = await run((r) => r.loadResolved("C1"));
    assert.match(q, /where `churchId` = \? and `approvalStatus` in \(\?, \?\) order by `start` desc/);
  });
});

// #1508: the decider and decision time are written on save, and left alone when absent.
describe("EventRepo.save resolvedBy / resolvedDate", () => {
  it("writes both columns when the decision is set", async () => {
    const q = await run((r) => r.save({ id: "E1", churchId: "C1", resolvedBy: "P1", resolvedDate: new Date("2026-11-11T15:00:00Z") }));
    assert.match(q, /^update `events` set .*`resolvedBy` = \?.*`resolvedDate` = \?/);
  });

  it("does not touch either column on a plain edit", async () => {
    const q = await run((r) => r.save({ id: "E1", churchId: "C1", title: "Picnic" }));
    assert.doesNotMatch(q, /resolvedBy|resolvedDate/);
  });
});
