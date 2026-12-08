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
  return queries[0];
};

const locationParam = (q: { sql: string; parameters: readonly unknown[] }) => {
  const columns = q.sql.startsWith("insert")
    ? q.sql.slice(q.sql.indexOf("(") + 1, q.sql.indexOf(")")).split(",").map((c) => c.trim())
    : [...q.sql.matchAll(/`(\w+)` = \?/g)].map((m) => `\`${m[1]}\``);
  const index = columns.indexOf("`location`");
  assert.ok(index >= 0);
  return q.parameters[index];
};

describe("EventRepo.save location", () => {
  it("writes the location on insert", async () => {
    const q = await run((r) => r.save({ churchId: "C1", title: "Picnic", location: "City Park, shelter 3" }));
    assert.match(q.sql, /^insert into `events`/);
    assert.equal(locationParam(q), "City Park, shelter 3");
  });

  it("writes the location on update", async () => {
    const q = await run((r) => r.save({ id: "E1", churchId: "C1", title: "Picnic", location: "Fellowship Hall" }));
    assert.match(q.sql, /^update `events`/);
    assert.equal(locationParam(q), "Fellowship Hall");
  });

  it("clears a blanked location to null", async () => {
    const q = await run((r) => r.save({ id: "E1", churchId: "C1", title: "Picnic", location: "" }));
    assert.equal(locationParam(q), null);
  });

  it("leaves the stored location alone when an update omits it", async () => {
    const q = await run((r) => r.save({ id: "E1", churchId: "C1", title: "Picnic" }));
    assert.match(q.sql, /^update `events`/);
    assert.ok(!q.sql.includes("`location`"));
  });
});
