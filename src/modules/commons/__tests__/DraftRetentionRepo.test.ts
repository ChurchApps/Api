import "reflect-metadata";
import assert from "node:assert/strict";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { after, describe, it, mock } from "node:test";
import { Kysely, SqliteDialect } from "kysely";
import { sqliteSql } from "../../../shared/infrastructure/demo/sqliteSql.js";

// The stamps are written with SQL JSON functions, so run them on a real database.
const file = new DatabaseSync(":memory:");
file.function("now", () => new Date().toISOString().slice(0, 19).replace("T", " "));
file.function("json_unquote", (v) => v);
file.exec("create table submissions (id text primary key, status text, reviewReason text, payload text, filesChanged text, createdAt text)");
const db = new Kysely({
  dialect: new SqliteDialect({
    database: {
      close: () => file.close(),
      prepare: (sql: string) => {
        const st = file.prepare(sqliteSql(sql));
        return { reader: /^select/i.test(sql), all: (p: readonly unknown[]) => st.all(...p as SQLInputValue[]), run: (p: readonly unknown[]) => st.run(...p as SQLInputValue[]), iterate: (p: readonly unknown[]) => st.iterate(...p as SQLInputValue[]) };
      }
    }
  })
});
mock.module("../db/index.js", { exports: { getDb: () => db } });
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: { shortId: () => "id000000001" } } });
mock.module("@churchapps/helpers", { exports: { ...(await import("../__mocks__/churchappsHelpers.js")) } });
const { SubmissionRepo } = await import("../repositories/SubmissionRepo.js");

describe("SubmissionRepo draft retention", () => {
  after(async () => { await db.destroy(); });
  const repo = new SubmissionRepo();
  const add = (id: string, reviewReason: string | null, createdAt = "2020-01-01 00:00:00") => file.prepare("insert into submissions values (?, 'draft', ?, ?, null, ?)").run(id, reviewReason, JSON.stringify({ name: "Hymn" }), createdAt);

  it("stamps a draft in place, and an edit clears the warning", async () => {
    add("a", null);
    await repo.markDeletionWarned(await repo.loadById("a"));
    assert.ok((await repo.loadById("a")).payload.deletionWarnedAt);
    await repo.touchDraft("a");
    const { payload } = await repo.loadById("a");
    assert.equal(payload.name, "Hymn");
    assert.ok(payload.draftEditedAt);
    assert.equal(payload.deletionWarnedAt, undefined);
  });

  it("does not mark a draft edited after it was loaded as warned", async () => {
    add("b", null);
    const loaded = await repo.loadById("b");
    await repo.touchDraft("b");
    await repo.markDeletionWarned(loaded);
    assert.equal((await repo.loadById("b")).payload.deletionWarnedAt, undefined);
  });

  it("leaves out recent drafts and ones sent back for changes", async () => {
    add("c", "changes");
    add("d", "quality");
    add("e", null, "2999-01-01 00:00:00");
    assert.deepEqual((await repo.loadOldDrafts(76)).map((r) => r.id).sort(), ["a", "b", "d"]);
  });
});
