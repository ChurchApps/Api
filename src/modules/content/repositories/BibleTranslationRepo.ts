import { injectable } from "inversify";
import { UniqueIdHelper } from "@churchapps/apihelper";
import { getDb } from "../db/index.js";
import { BibleTranslation } from "../models/index.js";

@injectable()
export class BibleTranslationRepo {
  public async save(model: BibleTranslation) {
    const values = {
      abbreviation: model.abbreviation,
      name: model.name,
      nameLocal: model.nameLocal,
      description: model.description,
      source: model.source,
      sourceKey: model.sourceKey,
      language: model.language,
      countries: model.countries,
      copyright: model.copyright,
      attributionRequired: model.attributionRequired,
      attributionString: model.attributionString
    };
    if (model.id) {
      await getDb().updateTable("bibleTranslations").set(values).where("id", "=", model.id).execute();
    } else {
      model.id = UniqueIdHelper.shortId();
      await getDb().insertInto("bibleTranslations").values({ id: model.id, ...values }).execute();
    }
    return model;
  }

  public async delete(id: string) {
    await getDb().deleteFrom("bibleTranslations").where("id", "=", id).execute();
  }

  public async load(id: string): Promise<BibleTranslation | undefined> {
    return (await getDb().selectFrom("bibleTranslations").selectAll().where("id", "=", id).executeTakeFirst()) ?? null;
  }

  public async loadBySourceKey(source: string | null, sourceKey: string): Promise<BibleTranslation | undefined> {
    if (source) {
      return (await getDb().selectFrom("bibleTranslations").selectAll()
        .where("source", "=", source)
        .where("sourceKey", "=", sourceKey)
        .executeTakeFirst()) ?? null;
    }
    return (await getDb().selectFrom("bibleTranslations").selectAll()
      .where("sourceKey", "=", sourceKey)
      .executeTakeFirst()) ?? null;
  }

  public async loadByAbbreviation(abbreviation: string): Promise<BibleTranslation | undefined> {
    return (await getDb().selectFrom("bibleTranslations").selectAll()
      .where("abbreviation", "=", abbreviation)
      .executeTakeFirst()) ?? null;
  }

  public async loadAll(): Promise<BibleTranslation[]> {
    return getDb().selectFrom("bibleTranslations").selectAll().orderBy("name").execute();
  }

  public async loadNeedingCopyrights(): Promise<BibleTranslation[]> {
    return getDb().selectFrom("bibleTranslations").selectAll().where("copyright", "is", null).execute();
  }

  public async saveAll(models: BibleTranslation[]) {
    return Promise.all(models.map(model => this.save(model)));
  }

  public convertToModel(data: BibleTranslation) { return data; }
  public convertAllToModel(data: BibleTranslation[]) { return data || []; }

  protected rowToModel(row: BibleTranslation): BibleTranslation {
    return {
      id: row.id,
      abbreviation: row.abbreviation,
      name: row.name,
      nameLocal: row.nameLocal,
      description: row.description,
      source: row.source,
      sourceKey: row.sourceKey,
      language: row.language,
      countries: row.countries,
      copyright: row.copyright,
      attributionRequired: row.attributionRequired,
      attributionString: row.attributionString
    };
  }
}
