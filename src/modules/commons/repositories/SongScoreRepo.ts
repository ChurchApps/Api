import { injectable } from "inversify";
import { getDb } from "../db/index.js";
import type { SongDoctrineScore, SongSingabilityScore } from "../models/index.js";

/** Doctrine and singability scores, computed in the content repo (tools/scores.mjs). Admin writes only: nothing reads them back for the site yet. */
@injectable()
export class SongScoreRepo {
  /** Replaces every row of each song named, so a denomination that is no longer scored does not linger. */
  public async replaceDoctrine(rows: SongDoctrineScore[]): Promise<void> {
    if (!rows.length) return;
    await getDb().deleteFrom("songDoctrineScores").where("songId", "in", [...new Set(rows.map((r) => r.songId))]).execute();
    await getDb().insertInto("songDoctrineScores").values(rows).execute();
  }

  public async replaceSingability(rows: SongSingabilityScore[]): Promise<void> {
    if (!rows.length) return;
    await getDb().deleteFrom("songSingabilityScores").where("songId", "in", rows.map((r) => r.songId)).execute();
    await getDb().insertInto("songSingabilityScores").values(rows).execute();
  }

  /** The words changed: the doctrine scores describe a text that is gone. */
  public async deleteDoctrine(songId: string): Promise<void> {
    await getDb().deleteFrom("songDoctrineScores").where("songId", "=", songId).execute();
  }

  /** The melody changed. */
  public async deleteSingability(songId: string): Promise<void> {
    await getDb().deleteFrom("songSingabilityScores").where("songId", "=", songId).execute();
  }
}
