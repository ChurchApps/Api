import { injectable } from "inversify";
import { UniqueIdHelper } from "@churchapps/apihelper";
import { getDb } from "../db/index.js";
import { BibleBook } from "../models/index.js";

@injectable()
export class BibleBookRepo {
  public async save(model: BibleBook) {
    const values = {
      translationKey: model.translationKey,
      keyName: model.keyName,
      abbreviation: model.abbreviation,
      name: model.name,
      sort: model.sort
    };
    if (model.id) {
      await getDb().updateTable("bibleBooks").set(values).where("id", "=", model.id).execute();
    } else {
      model.id = UniqueIdHelper.shortId();
      await getDb().insertInto("bibleBooks").values({ id: model.id, ...values }).execute();
    }
    return model;
  }

  public async delete(id: string) {
    await getDb().deleteFrom("bibleBooks").where("id", "=", id).execute();
  }

  public async load(id: string): Promise<BibleBook | undefined> {
    return (await getDb().selectFrom("bibleBooks").selectAll().where("id", "=", id).executeTakeFirst()) ?? null;
  }

  public async loadAll(translationKey: string): Promise<BibleBook[]> {
    return getDb().selectFrom("bibleBooks").selectAll().where("translationKey", "=", translationKey).orderBy("sort").execute();
  }

  public async saveAll(models: BibleBook[]) {
    return Promise.all(models.map(model => this.save(model)));
  }

  public convertToModel(data: BibleBook) { return data; }
  public convertAllToModel(data: BibleBook[]) { return data || []; }

  protected rowToModel(row: BibleBook): BibleBook {
    return {
      id: row.id,
      translationKey: row.translationKey,
      keyName: row.keyName,
      abbreviation: row.abbreviation,
      name: row.name,
      sort: row.sort
    };
  }
}
