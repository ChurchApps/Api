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

mock.module("../db/index.js", { exports: { getDb: () => db } });
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: {} } });
mock.module("@churchapps/helpers", { exports: { ...(await import("../__mocks__/churchappsHelpers.js")) } });
const { SongRepo } = await import("../repositories/SongRepo.js");


it("only indexes published lyrics, preserving unlabeled lines and removing chords", async () => {
  sqlite.exec(`CREATE TABLE assets(id text, status text);
    CREATE TABLE songs(assetId text, authorId text, chordPro text);
    CREATE TABLE authors(id text);
    INSERT INTO assets VALUES ('one','published'),('two','draft');
    INSERT INTO songs VALUES ('one',null,'{key: D}\nVerse 1\nwas [G]blind\n\nI [D]see'),('two',null,'Secret');`);
  assert.deepEqual(await new SongRepo().lyricIndex(), [{ id: "one", lyrics: "was blind I see" }]);
});
