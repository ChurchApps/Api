import { injectable } from "inversify";
import { sql } from "kysely";
import { DateHelper, UniqueIdHelper } from "@churchapps/apihelper";
import { isSqlite } from "../db/context.js";
import { getDb } from "../db/index.js";
import { Song } from "../models/index.js";
import { loadSongDetailsByIds } from "./SongDetailLookup.js";

@injectable()
export class SongRepo {
  public async save(model: Song) {
    return model.id ? this.update(model) : this.create(model);
  }

  private async create(model: Song): Promise<Song> {
    model.id = UniqueIdHelper.shortId();
    await getDb().insertInto("songs").values({
      id: model.id,
      churchId: model.churchId,
      songDetailId: model.songDetailId,
      name: model.name,
      dateAdded: model.dateAdded ? DateHelper.toMysqlDate(model.dateAdded) : model.dateAdded,
      categoryName: SongRepo.cleanCategory(model.categoryName)
    }).execute();
    return model;
  }

  private async update(model: Song): Promise<Song> {
    const values: Record<string, unknown> = {
      songDetailId: model.songDetailId,
      name: model.name,
      dateAdded: model.dateAdded ? DateHelper.toMysqlDate(model.dateAdded) : model.dateAdded
    };
    // Callers that post a song without the field (older clients, imports) must not wipe its category.
    if (model.categoryName !== undefined) values.categoryName = SongRepo.cleanCategory(model.categoryName);
    await getDb().updateTable("songs").set(values).where("id", "=", model.id).where("churchId", "=", model.churchId).execute();
    return model;
  }

  // A blank category stores as null so the song stays uncategorized (#1730).
  private static cleanCategory(categoryName?: string | null): string | null {
    return categoryName?.trim().slice(0, 50) || null;
  }

  // The church's song categories, most used first, for the Songs page chips.
  public async loadCategories(churchId: string): Promise<string[]> {
    const rows = await getDb().selectFrom("songs")
      .select(["categoryName", (eb) => eb.fn.countAll().as("total")])
      .where("churchId", "=", churchId)
      .where("categoryName", "is not", null)
      .where("categoryName", "<>", "")
      .groupBy("categoryName")
      .orderBy("total", "desc")
      .orderBy("categoryName")
      .execute();
    return rows.map((r) => r.categoryName as string);
  }

  public async delete(churchId: string, id: string) {
    await getDb().deleteFrom("songs").where("churchId", "=", churchId).where("id", "=", id).execute();
  }

  public async load(churchId: string, id: string): Promise<Song | undefined> {
    return (await getDb().selectFrom("songs").selectAll().where("id", "=", id).where("churchId", "=", churchId).executeTakeFirst()) ?? null;
  }

  public async loadAll(churchId: string): Promise<Song[]> {
    return getDb().selectFrom("songs").selectAll().where("churchId", "=", churchId).orderBy("name").execute();
  }

  // Song pickers only ever render a short list, so cap the join to keep large
  // libraries from paying for (and downloading) every matching arrangement key.
  public static readonly searchLimit = 100;

  public async search(churchId: string, query: string, limit: number = SongRepo.searchLimit) {
    if (isSqlite()) {
      const localRows = await getDb().selectFrom("songs as s")
        .innerJoin("arrangements as a", (join) => join.onRef("a.songId", "=", "s.id").on("a.churchId", "=", churchId))
        .innerJoin("arrangementKeys as ak", (join) => join.onRef("ak.arrangementId", "=", "a.id").on("ak.churchId", "=", churchId))
        .select([
          "s.songDetailId",
          "ak.id as arrangementKeyId",
          "ak.keySignature as arrangementKeySignature",
          "ak.shortDescription",
          "a.name as arrangementName",
          "a.seconds as arrangementSeconds"
        ])
        .where("s.churchId", "=", churchId)
        .execute();
      const detailIds = [...new Set(localRows.map((row) => row.songDetailId).filter((id): id is string => Boolean(id)))];
      const details = await loadSongDetailsByIds(detailIds, query);
      const detailsById = new Map(details.map((detail) => [detail.id, detail]));
      return localRows
        .flatMap((row) => {
          const detail = detailsById.get(row.songDetailId);
          if (!detail) return [];
          const { songDetailId: _songDetailId, ...arrangement } = row;
          return [{ ...detail, ...arrangement }];
        })
        .sort((a, b) => (a.title || "").localeCompare(b.title || "", undefined, { sensitivity: "base" }) || (a.artist || "").localeCompare(b.artist || "", undefined, { sensitivity: "base" }))
        .slice(0, limit);
    }
    const q = "%" + query.replace(/ /g, "%") + "%";
    return getDb().selectFrom("songs as s")
      // Scope every join to the church so MySQL starts from this church's
      // arrangements instead of scanning every church's arrangement keys.
      .innerJoin("arrangements as a", (join) => join.onRef("a.songId", "=", "s.id").on("a.churchId", "=", churchId))
      .innerJoin("arrangementKeys as ak", (join) => join.onRef("ak.arrangementId", "=", "a.id").on("ak.churchId", "=", churchId))
      .innerJoin("songDetails as sd", "sd.id", "s.songDetailId")
      .selectAll("sd")
      .select(["ak.id as arrangementKeyId", "ak.keySignature as arrangementKeySignature", "ak.shortDescription", "a.name as arrangementName", "a.seconds as arrangementSeconds"])
      .where("s.churchId", "=", churchId)
      .where((eb) => eb.or([
        eb(sql`concat(sd.title, ' ', sd.artist)`, "like", q),
        eb(sql`concat(sd.artist, ' ', sd.title)`, "like", q)
      ]))
      .orderBy("sd.title")
      .orderBy("sd.artist")
      .limit(limit)
      .execute();
  }

  public convertToModel(_churchId: string, data: Song) { return data; }
  public convertAllToModel(_churchId: string, data: Song[]) { return data || []; }

  protected rowToModel(row: Song): Song {
    return {
      id: row.id,
      churchId: row.churchId,
      songDetailId: row.songDetailId,
      name: row.name,
      dateAdded: row.dateAdded,
      categoryName: row.categoryName
    };
  }
}
