import "reflect-metadata";
import assert from "node:assert/strict";
import { after, it, mock } from "node:test";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { Kysely, SqliteDialect } from "kysely";

const sqlite = new DatabaseSync(":memory:");
const db = new Kysely<unknown>({
  dialect: new SqliteDialect({
    database: {
      close: () => sqlite.close(),
      prepare: (sql: string) => {
        const stmt = sqlite.prepare(sql);
        return {
          reader: /^select/i.test(sql),
          all: (params: SQLInputValue[]) => stmt.all(...params),
          run: (params: SQLInputValue[]) => stmt.run(...params),
          iterate: (params: SQLInputValue[]) => stmt.iterate(...params)
        };
      }
    }
  })
});
after(() => db.destroy());

mock.module("../../db/index.js", { exports: { getDb: () => db } });
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: {} } });
const { AssignmentRepo } = await import("../AssignmentRepo.js");

it("reserves the last opening once and keeps replacement and tenant boundaries", async () => {
  sqlite.exec(`
    CREATE TABLE positions (id TEXT, churchId TEXT, count INTEGER);
    CREATE TABLE assignments (id TEXT, churchId TEXT, positionId TEXT, personId TEXT, status TEXT, declineReason TEXT);
    INSERT INTO positions VALUES ('role','church',1);
    INSERT INTO assignments VALUES ('a','church','role','one','Declined','Away'),
      ('b','church','role','two','Declined',NULL), ('c','church','role','three','Unconfirmed',NULL);
  `);
  const repo = new AssignmentRepo();
  const original = { id: "a", personId: "one", positionId: "role" };
  assert.equal(await repo.reacceptIfOpen("church", original), false);
  sqlite.exec("UPDATE assignments SET status = 'Declined' WHERE id = 'c'");
  assert.equal(await repo.reacceptIfOpen("other", original), false);
  const results = await Promise.all([
    repo.reacceptIfOpen("church", original),
    repo.reacceptIfOpen("church", { id: "b", personId: "two", positionId: "role" })
  ]);
  assert.equal(results.filter(Boolean).length, 1);
  assert.equal(sqlite.prepare("SELECT declineReason FROM assignments WHERE status='Accepted'").get()?.declineReason, null);
});
