import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { CompiledQuery, DummyDriver, Kysely, MysqlAdapter, MysqlIntrospector, MysqlQueryCompiler, QueryResult } from "kysely";
import type { ContentDatabase } from "../../db/DatabaseTypes.js";
import type { BibleVerseText } from "../../models/index.js";

const getDb = mock.fn<(...args: unknown[]) => unknown>();
mock.module("../../db/index.js", { exports: { getDb } });
mock.module("@churchapps/apihelper", { exports: { DateHelper: undefined, UniqueIdHelper: { shortId: () => "gen_id" } } });

const { BibleVerseTextRepo } = await import("../BibleVerseTextRepo.js");

const verses = (chapter: number, from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => ({ chapterNumber: chapter, verseNumber: from + i })) as BibleVerseText[];

describe("BibleVerseTextRepo.coversRange", () => {
  it("accepts a complete contiguous range", () => {
    assert.equal(BibleVerseTextRepo.coversRange(verses(3, 14, 18), "JHN.3.14", "JHN.3.18"), true);
    assert.equal(BibleVerseTextRepo.coversRange([...verses(3, 35, 36), ...verses(4, 1, 2)], "JHN.3.35", "JHN.4.2"), true);
  });

  it("rejects a cached subset of the requested range", () => {
    assert.equal(BibleVerseTextRepo.coversRange([], "JHN.3.1", "JHN.3.5"), false);
    assert.equal(BibleVerseTextRepo.coversRange(verses(3, 1, 5), "JHN.3.1", "JHN.3.12"), false);
    assert.equal(BibleVerseTextRepo.coversRange([...verses(3, 1, 5), ...verses(3, 10, 12)], "JHN.3.1", "JHN.3.12"), false);
  });
});

// Production: GET /content/bibles/:translationKey/verses/... was in the slow log (580 requests over 1 s in a week).
// The cache read used only the translationKey part of idx_bibleVerseTexts_translationKey_verseKey, so it read every
// cached verse of the translation and filtered by book afterwards. A verseKey prefix lets the index stop at the book.
describe("BibleVerseTextRepo.loadRange", () => {
  it("bounds the read by the book's verseKey prefix and keeps the original filters", async () => {
    const { db, queries } = capturingDb(verses(3, 14, 18));
    getDb.mock.mockImplementation(() => db);
    const result = await new BibleVerseTextRepo().loadRange("ENGWEBP", "JHN.3.16", "JHN.3.17");
    assert.equal(queries.length, 1);
    assert.match(queries[0].sql, /where `translationKey` = \? and `verseKey` like \? and `bookKey` = \? and `chapterNumber` >= \? and `chapterNumber` <= \? order by `chapterNumber`, `verseNumber`/);
    assert.deepEqual(queries[0].parameters, ["ENGWEBP", "JHN.%", "JHN", 3, 3]);
    assert.deepEqual(result.map((r) => r.verseNumber), [16, 17]);
  });

  it("escapes LIKE wildcards in the book key", async () => {
    const { db, queries } = capturingDb([]);
    getDb.mock.mockImplementation(() => db);
    await new BibleVerseTextRepo().loadRange("T1", "A_B.1.1", "A_B.2.3");
    assert.deepEqual(queries[0].parameters, ["T1", "A\\_B.%", "A_B", 1, 2]);
  });
});

function capturingDb(rows: unknown[]) {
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
  return { db, queries };
}
