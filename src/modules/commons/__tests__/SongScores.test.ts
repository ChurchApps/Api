import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { sqliteFixture } from "../../../__tests__/sqliteFixture.spec.js";
import type { CommonsDatabase } from "../db/DatabaseTypes.js";

const db = sqliteFixture<CommonsDatabase>("commons");
mock.module("../db/index.js", { exports: { getDb: () => db } });

const { SongScoreRepo } = await import("../repositories/SongScoreRepo.js");
const { parseSongScores } = await import("../helpers/SongScoreHelper.js");

const SONG = "YxPfAFYWOaG", OTHER = "HLUq1nNdYTI";
const doctrine = (songId: string, denominationKey: string, agreement: number | null, substance = 80) => ({ songId, denominationKey, agreement, substance });
const saved = async () => (await db.selectFrom("songDoctrineScores").selectAll().orderBy("songId").orderBy("denominationKey").execute()).map((r) => [r.songId, r.denominationKey, r.agreement, r.substance]);

describe("SongScoreRepo", () => {
  it("replaces every row of the songs named and leaves other songs alone", async () => {
    const repo = new SongScoreRepo();
    await repo.replaceDoctrine([doctrine(SONG, "cat", 97), doctrine(SONG, "old", 50), doctrine(OTHER, "cat", null, 0)]);
    await repo.replaceDoctrine([doctrine(SONG, "cat", 91), doctrine(SONG, "sbc", 100)]);
    assert.deepEqual(await saved(), [[OTHER, "cat", null, 0], [SONG, "cat", 91, 80], [SONG, "sbc", 100, 80]]);
    await repo.deleteDoctrine(SONG);
    assert.deepEqual(await saved(), [[OTHER, "cat", null, 0]]);
  });

  it("keeps a singability score to one decimal, and a song without one has no row", async () => {
    const repo = new SongScoreRepo();
    await repo.replaceSingability([{ songId: SONG, score: 77.4, lowReliability: false }, { songId: OTHER, score: 61, lowReliability: true }]);
    await repo.replaceSingability([{ songId: SONG, score: 80.1, lowReliability: false }]);
    await repo.deleteSingability(OTHER);
    const rows = await db.selectFrom("songSingabilityScores").selectAll().execute();
    assert.deepEqual(rows.map((r) => [r.songId, r.score, !!r.lowReliability]), [[SONG, 80.1, false]]);
  });
});

describe("parseSongScores", () => {
  it("accepts good rows and drops unknown fields", () => {
    const r = parseSongScores({ doctrine: [{ ...doctrine(SONG, "cat", 97), extra: 1 }], singability: [{ songId: SONG, score: 77.4, lowReliability: false }] });
    assert.deepEqual(r, { doctrine: [doctrine(SONG, "cat", 97)], singability: [{ songId: SONG, score: 77.4, lowReliability: false }] });
  });

  for (const [name, body] of [
    ["nothing", {}],
    ["no body", undefined],
    ["a list that is not one", { doctrine: "x" }],
    ["an empty row", { doctrine: [null] }],
    ["a score over 100", { doctrine: [doctrine(SONG, "cat", 101)] }],
    ["an agreement on a song that teaches nothing", { doctrine: [doctrine(SONG, "cat", 90, 0)] }],
    ["a bad song id", { singability: [{ songId: "x", score: 1, lowReliability: false }] }],
    ["the same row twice", { doctrine: [doctrine(SONG, "cat", 1), doctrine(SONG, "cat", 2)] }],
    ["too many rows", { doctrine: Array(501).fill(doctrine(SONG, "cat", 1)) }]
  ] as const) {
    it(`refuses ${name}`, () => assert.ok(parseSongScores(body as never).error));
  }
});
