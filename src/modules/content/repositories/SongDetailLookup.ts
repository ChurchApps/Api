import { sql } from "kysely";
import { getDb } from "../db/index.js";
import { SongDetail } from "../models/index.js";

// songDetails are shared MySQL rows, even when a church's songs live in SQLite.
// Resolve only IDs referenced by that church, in bounded batches, so the shared
// catalog is never scanned or exposed as part of the church-local query.
export async function loadSongDetailsByIds(ids: string[], search?: string): Promise<SongDetail[]> {
  if (ids.length === 0) return [];
  const result: SongDetail[] = [];
  const batchSize = 400;
  for (let i = 0; i < ids.length; i += batchSize) {
    const batch = ids.slice(i, i + batchSize);
    let query = getDb().selectFrom("songDetails").selectAll().where("id", "in", batch);
    if (search) {
      const q = "%" + search.replace(/ /g, "%") + "%";
      query = query.where((eb) => eb.or([
        eb(sql`concat(title, ' ', artist)`, "like", q),
        eb(sql`concat(artist, ' ', title)`, "like", q)
      ]));
    }
    result.push(...await query.orderBy("title").orderBy("artist").execute());
  }
  return result;
}
