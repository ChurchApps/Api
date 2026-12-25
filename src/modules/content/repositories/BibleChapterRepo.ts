import { injectable } from "inversify";
import { UniqueIdHelper } from "@churchapps/apihelper";
import { getDb } from "../db/index.js";
import { BibleChapter } from "../models/index.js";

@injectable()
export class BibleChapterRepo {
  public async save(model: BibleChapter) {
    const values = {
      translationKey: model.translationKey,
      bookKey: model.bookKey,
      keyName: model.keyName,
      number: model.number
    };
    if (model.id) {
      await getDb().updateTable("bibleChapters").set(values).where("id", "=", model.id).execute();
    } else {
      model.id = UniqueIdHelper.shortId();
      await getDb().insertInto("bibleChapters").values({ id: model.id, ...values }).execute();
    }
    return model;
  }

  public async delete(id: string) {
    await getDb().deleteFrom("bibleChapters").where("id", "=", id).execute();
  }

  public async load(id: string): Promise<BibleChapter | undefined> {
    return (await getDb().selectFrom("bibleChapters").selectAll().where("id", "=", id).executeTakeFirst()) ?? null;
  }

  public async loadByBook(translationKey: string, bookKey: string): Promise<BibleChapter[]> {
    return getDb().selectFrom("bibleChapters").selectAll()
      .where("translationKey", "=", translationKey)
      .where("bookKey", "=", bookKey)
      .orderBy("number").execute();
  }

  public async saveAll(models: BibleChapter[]) {
    return Promise.all(models.map(model => this.save(model)));
  }

  public convertToModel(data: BibleChapter) { return data; }
  public convertAllToModel(data: BibleChapter[]) { return data || []; }

  protected rowToModel(row: BibleChapter): BibleChapter {
    return {
      id: row.id,
      translationKey: row.translationKey,
      bookKey: row.bookKey,
      keyName: row.keyName,
      number: row.number
    };
  }
}
