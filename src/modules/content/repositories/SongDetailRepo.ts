import { anyAcrossChurches } from "../../../shared/infrastructure/demo/ChurchStore.js";
import { injectable } from "inversify";
import { sql } from "kysely";
import { UniqueIdHelper } from "@churchapps/apihelper";
import { isSqlite } from "../db/context.js";
import { getDb } from "../db/index.js";
import { SongDetail } from "../models/index.js";
import { loadSongDetailsByIds } from "./SongDetailLookup.js";

@injectable()
export class SongDetailRepo {
  public async save(model: SongDetail) {
    return model.id ? this.update(model) : this.create(model);
  }

  private async create(model: SongDetail): Promise<SongDetail> {
    model.id = UniqueIdHelper.shortId();
    await getDb().insertInto("songDetails").values({
      id: model.id,
      praiseChartsId: model.praiseChartsId,
      title: model.title,
      artist: model.artist,
      album: model.album,
      language: model.language,
      thumbnail: model.thumbnail,
      releaseDate: model.releaseDate,
      bpm: model.bpm,
      keySignature: model.keySignature,
      seconds: model.seconds,
      meter: model.meter,
      tones: model.tones
    }).execute();
    return model;
  }

  private async update(model: SongDetail): Promise<SongDetail> {
    await getDb().updateTable("songDetails").set({
      praiseChartsId: model.praiseChartsId,
      title: model.title,
      artist: model.artist,
      album: model.album,
      language: model.language,
      thumbnail: model.thumbnail,
      releaseDate: model.releaseDate,
      bpm: model.bpm,
      keySignature: model.keySignature,
      seconds: model.seconds,
      meter: model.meter,
      tones: model.tones
    }).where("id", "=", model.id).execute();
    return model;
  }

  // SongDetails is a global table (no churchId)
  public async delete(_churchId: string, id: string) {
    await getDb().deleteFrom("songDetails").where("id", "=", id).execute();
  }

  public async load(_churchId: string, id: string): Promise<SongDetail | undefined> {
    return (await getDb().selectFrom("songDetails").selectAll().where("id", "=", id).executeTakeFirst()) ?? null;
  }

  public async loadAll(_churchId: string): Promise<SongDetail[]> {
    return getDb().selectFrom("songDetails").selectAll().orderBy("title").orderBy("artist").execute();
  }

  // Global methods without churchId
  public async loadGlobal(id: string) {
    return (await getDb().selectFrom("songDetails").selectAll().where("id", "=", id).executeTakeFirst()) ?? null;
  }

  public async deleteGlobal(id: string) {
    await getDb().deleteFrom("songDetails").where("id", "=", id).execute();
  }

  public async search(query: string) {
    const q = "%" + query.replace(/ /g, "%") + "%";
    return getDb().selectFrom("songDetails").selectAll()
      .where((eb) => eb.or([
        eb(sql`concat(title, ' ', artist)`, "like", q),
        eb(sql`concat(artist, ' ', title)`, "like", q)
      ]))
      .execute();
  }

  // Global rows may only be changed by a church when no other church's songs point at them.
  public async isExclusiveTo(churchId: string, id: string): Promise<boolean> {
    const sd = await this.loadGlobal(id);
    if (!sd) return false;
    // One other church using it is enough; do not open every church file.
    const usedElsewhere = await anyAcrossChurches(() => getDb().selectFrom("songs").select("id").where("songDetailId", "=", id).where("churchId", "<>", churchId).executeTakeFirst(), true, "songs");
    return !usedElsewhere;
  }

  public async loadByPraiseChartsId(praiseChartsId: string): Promise<SongDetail | null> {
    return (await getDb().selectFrom("songDetails").selectAll().where("praiseChartsId", "=", praiseChartsId).executeTakeFirst()) ?? null;
  }

  public async loadForChurch(churchId: string, limit?: number, offset?: number, search?: string, category?: string) {
    if (isSqlite()) {
      const songQuery = getDb().selectFrom("songs")
        .select(["id as songId", "songDetailId", "churchId", "categoryName"])
        .where("churchId", "=", churchId);
      const songs = category ? await songQuery.where("categoryName", "=", category).execute() : await songQuery.execute();
      const detailIds = [...new Set(songs.map((song) => song.songDetailId).filter((id): id is string => Boolean(id)))];
      const details = await loadSongDetailsByIds(detailIds, search);
      const songsByDetailId = new Map<string, typeof songs>();
      for (const song of songs) {
        const rows = songsByDetailId.get(song.songDetailId) || [];
        rows.push(song);
        songsByDetailId.set(song.songDetailId, rows);
      }
      const rows = details.flatMap((detail) => (songsByDetailId.get(detail.id) || []).map((song) => ({
        ...detail,
        songId: song.songId,
        churchId: song.churchId,
        categoryName: song.categoryName
      }))).sort((a, b) => (a.title || "").localeCompare(b.title || "", undefined, { sensitivity: "base" }) || (a.artist || "").localeCompare(b.artist || "", undefined, { sensitivity: "base" }));
      const start = offset ?? 0;
      return limit === undefined ? rows.slice(start) : rows.slice(start, start + limit);
    }
    let query = getDb().selectFrom("songs as s")
      .innerJoin("songDetails as sd", "sd.id", "s.songDetailId")
      .selectAll("sd")
      .select(["s.id as songId", "s.churchId", "s.categoryName"])
      .where("s.churchId", "=", churchId);

    if (category) query = query.where("s.categoryName", "=", category);

    if (search) {
      const q = "%" + search.replace(/ /g, "%") + "%";
      query = query.where((eb) => eb.or([
        eb(sql`concat(sd.title, ' ', sd.artist)`, "like", q),
        eb(sql`concat(sd.artist, ' ', sd.title)`, "like", q)
      ]));
    }

    query = query.orderBy("sd.title").orderBy("sd.artist");

    if (limit !== undefined) {
      query = query.limit(limit);
    }
    if (offset !== undefined) {
      query = query.offset(offset);
    }

    return query.execute();
  }

  public async loadCountForChurch(churchId: string, search?: string, category?: string) {
    if (isSqlite()) {
      const songQuery = getDb().selectFrom("songs")
        .select(["songDetailId"])
        .where("churchId", "=", churchId);
      const songs = category ? await songQuery.where("categoryName", "=", category).execute() : await songQuery.execute();
      const detailIds = [...new Set(songs.map((song) => song.songDetailId).filter((id): id is string => Boolean(id)))];
      const details = await loadSongDetailsByIds(detailIds, search);
      const songCounts = new Map<string, number>();
      for (const song of songs) songCounts.set(song.songDetailId, (songCounts.get(song.songDetailId) || 0) + 1);
      return details.reduce((count, detail) => count + (songCounts.get(detail.id) || 0), 0);
    }
    let query = getDb().selectFrom("songs as s")
      .innerJoin("songDetails as sd", "sd.id", "s.songDetailId")
      .select((eb) => eb.fn.count("sd.id").as("count"))
      .where("s.churchId", "=", churchId);

    if (category) query = query.where("s.categoryName", "=", category);

    if (search) {
      const q = "%" + search.replace(/ /g, "%") + "%";
      query = query.where((eb) => eb.or([
        eb(sql`concat(sd.title, ' ', sd.artist)`, "like", q),
        eb(sql`concat(sd.artist, ' ', sd.title)`, "like", q)
      ]));
    }

    const result = await query.executeTakeFirst();
    return result?.count || 0;
  }

  public convertToModel(data: SongDetail) { return data; }
  public convertAllToModel(data: SongDetail[]) { return data || []; }

  protected rowToModel(row: SongDetail): SongDetail {
    return {
      id: row.id,
      praiseChartsId: row.praiseChartsId,
      title: row.title,
      artist: row.artist,
      album: row.album,
      language: row.language,
      thumbnail: row.thumbnail,
      releaseDate: row.releaseDate,
      bpm: row.bpm,
      keySignature: row.keySignature,
      seconds: row.seconds,
      meter: row.meter,
      tones: row.tones
    };
  }
}
