import { injectable } from "inversify";
import { UniqueIdHelper } from "@churchapps/apihelper";
import { isSqlite } from "../db/context.js";
import { getDb } from "../db/index.js";
import { SongDetailLink } from "../models/index.js";

@injectable()
export class SongDetailLinkRepo {
  public async save(model: SongDetailLink) {
    return model.id ? this.update(model) : this.create(model);
  }

  private async create(model: SongDetailLink): Promise<SongDetailLink> {
    model.id = UniqueIdHelper.shortId();
    await getDb().insertInto("songDetailLinks").values({
      id: model.id,
      songDetailId: model.songDetailId,
      service: model.service,
      serviceKey: model.serviceKey,
      url: model.url
    }).execute();
    return model;
  }

  private async update(model: SongDetailLink): Promise<SongDetailLink> {
    await getDb().updateTable("songDetailLinks").set({
      songDetailId: model.songDetailId,
      service: model.service,
      serviceKey: model.serviceKey,
      url: model.url
    }).where("id", "=", model.id).execute();
    return model;
  }

  public async delete(id: string) {
    await getDb().deleteFrom("songDetailLinks").where("id", "=", id).execute();
  }

  public async load(id: string): Promise<SongDetailLink | undefined> {
    return (await getDb().selectFrom("songDetailLinks").selectAll().where("id", "=", id).executeTakeFirst()) ?? null;
  }

  public async loadForSongDetail(songDetailId: string) {
    return getDb().selectFrom("songDetailLinks").selectAll()
      .where("songDetailId", "=", songDetailId)
      .orderBy("service").execute();
  }

  // One service's links (e.g. CCLI) for every song in the church's library, for the song exports.
  public async loadForChurchByService(churchId: string, service: string) {
    if (isSqlite()) {
      const songs = await getDb().selectFrom("songs").select("songDetailId").where("churchId", "=", churchId).execute();
      const songDetailIds = [...new Set(songs.map((song) => song.songDetailId).filter((id): id is string => Boolean(id)))];
      if (songDetailIds.length === 0) return [];
      return getDb().selectFrom("songDetailLinks").selectAll()
        .where("songDetailId", "in", songDetailIds)
        .where("service", "=", service)
        .distinct()
        .execute();
    }
    return getDb().selectFrom("songDetailLinks as l")
      .innerJoin("songs as s", "s.songDetailId", "l.songDetailId")
      .selectAll("l")
      .where("s.churchId", "=", churchId)
      .where("l.service", "=", service)
      .distinct()
      .execute();
  }

  public async loadByServiceAndKey(service: string, serviceKey: string) {
    return (await getDb().selectFrom("songDetailLinks").selectAll()
      .where("service", "=", service)
      .where("serviceKey", "=", serviceKey)
      .executeTakeFirst()) ?? null;
  }

  public convertToModel(data: SongDetailLink) { return data; }
  public convertAllToModel(data: SongDetailLink[]) { return data || []; }

  protected rowToModel(row: SongDetailLink): SongDetailLink {
    return {
      id: row.id,
      songDetailId: row.songDetailId,
      service: row.service,
      serviceKey: row.serviceKey,
      url: row.url
    };
  }
}
