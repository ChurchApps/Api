import { injectable } from "inversify";
import { UniqueIdHelper } from "@churchapps/apihelper";
import { getDb } from "../db/index.js";
import { BibleVerse } from "../models/index.js";

@injectable()
export class BibleVerseRepo {
  public async save(model: BibleVerse) {
    const values = {
      translationKey: model.translationKey,
      chapterKey: model.chapterKey,
      keyName: model.keyName,
      number: model.number
    };
    if (model.id) {
      await getDb().updateTable("bibleVerses").set(values).where("id", "=", model.id).execute();
    } else {
      model.id = UniqueIdHelper.shortId();
      await getDb().insertInto("bibleVerses").values({ id: model.id, ...values }).execute();
    }
    return model;
  }

  public async delete(id: string) {
    await getDb().deleteFrom("bibleVerses").where("id", "=", id).execute();
  }

  public async load(id: string): Promise<BibleVerse | undefined> {
    return (await getDb().selectFrom("bibleVerses").selectAll().where("id", "=", id).executeTakeFirst()) ?? null;
  }

  public async loadByChapter(translationKey: string, chapterKey: string): Promise<BibleVerse[]> {
    return getDb().selectFrom("bibleVerses").selectAll()
      .where("translationKey", "=", translationKey)
      .where("chapterKey", "=", chapterKey)
      .orderBy("number").execute();
  }

  public async saveAll(models: BibleVerse[]) {
    return Promise.all(models.map(model => this.save(model)));
  }

  public convertToModel(data: BibleVerse) { return data; }
  public convertAllToModel(data: BibleVerse[]) { return data || []; }

  protected rowToModel(row: BibleVerse): BibleVerse {
    return {
      id: row.id,
      translationKey: row.translationKey,
      chapterKey: row.chapterKey,
      keyName: row.keyName,
      number: row.number
    };
  }
}
