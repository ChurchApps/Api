import { ArrayHelper, UniqueIdHelper } from "@churchapps/apihelper";
import { saveSortOrder } from "./saveSortOrder.js";
import { getDb } from "../db/index.js";
import { Element } from "../models/index.js";
import { injectable } from "inversify";

@injectable()
export class ElementRepo {
  public async save(model: Element) {
    return model.id ? this.update(model) : this.create(model);
  }

  private toRow(model: Element) {
    return {
      sectionId: model.sectionId,
      blockId: model.blockId,
      elementType: model.elementType,
      sort: model.sort,
      parentId: model.parentId,
      answersJSON: model.answersJSON,
      stylesJSON: model.stylesJSON,
      animationsJSON: model.animationsJSON
    };
  }

  protected async create(model: Element): Promise<Element> {
    model.id = UniqueIdHelper.shortId();
    await getDb().insertInto("elements").values({ id: model.id, churchId: model.churchId, ...this.toRow(model) }).execute();
    return model;
  }

  private async update(model: Element): Promise<Element> {
    await getDb().updateTable("elements").set(this.toRow(model)).where("id", "=", model.id).where("churchId", "=", model.churchId).execute();
    return model;
  }

  public async delete(churchId: string, id: string) {
    await getDb().deleteFrom("elements").where("id", "=", id).where("churchId", "=", churchId).execute();
  }

  public async load(churchId: string, id: string): Promise<Element | undefined> {
    return (await getDb().selectFrom("elements").selectAll().where("id", "=", id).where("churchId", "=", churchId).executeTakeFirst()) ?? null;
  }

  public async loadAll(churchId: string): Promise<Element[]> {
    return getDb().selectFrom("elements").selectAll().where("churchId", "=", churchId).orderBy("sort").execute();
  }

  public async updateSortForBlock(churchId: string, blockId: string, parentId: string) {
    const elements = await this.loadForBlock(churchId, blockId);
    const updates: Promise<Element>[] = [];
    for (const [index, element] of elements.entries()) {
      if (element.parentId !== parentId || element.sort === index + 1) continue;
      element.sort = index + 1;
      updates.push(this.save(element));
    }
    await Promise.all(updates);
  }

  public async updateSort(churchId: string, sectionId: string, parentId: string) {
    const elements = await this.loadForSection(churchId, sectionId);
    const roots = ArrayHelper.getAll(elements, "parentId", null);
    const children = ArrayHelper.getAll(elements, "parentId", parentId);
    await Promise.all([
      saveSortOrder(roots, element => this.save(element)),
      saveSortOrder(children, element => this.save(element))
    ]);
  }

  public async loadForSection(churchId: string, sectionId: string) {
    return getDb().selectFrom("elements").selectAll()
      .where("churchId", "=", churchId)
      .where("sectionId", "=", sectionId)
      .orderBy("sort").execute();
  }

  public async loadForBlock(churchId: string, blockId: string) {
    return getDb().selectFrom("elements").selectAll()
      .where("churchId", "=", churchId)
      .where("blockId", "=", blockId)
      .orderBy("sort").execute();
  }

  public async loadForBlocks(churchId: string, blockIds: string[]) {
    if (!blockIds || blockIds.length === 0) return [];
    return getDb().selectFrom("elements").selectAll()
      .where("churchId", "=", churchId)
      .where("blockId", "in", blockIds)
      .orderBy("sort").execute();
  }

  public async loadForPage(churchId: string, pageId: string): Promise<Element[]> {
    const result = await getDb().selectFrom("elements as e")
      .innerJoin("sections as s", "s.id", "e.sectionId")
      .selectAll("e")
      .where((eb) => eb.or([
        eb("s.pageId", "=", pageId),
        eb.and([eb("s.pageId", "is", null), eb("s.blockId", "is", null)])
      ]))
      .where("e.churchId", "=", churchId)
      .orderBy("e.sort")
      .execute();
    return result;
  }

  public async insert(model: Element): Promise<Element> {
    return this.create(model);
  }

  public convertToModel(_churchId: string, data: Element) { return data; }
  public convertAllToModel(_churchId: string, data: Element[]) { return data || []; }

  protected rowToModel(row: Element): Element {
    return {
      id: row.id,
      churchId: row.churchId,
      sectionId: row.sectionId,
      blockId: row.blockId,
      elementType: row.elementType,
      sort: row.sort,
      parentId: row.parentId,
      answersJSON: row.answersJSON,
      stylesJSON: row.stylesJSON,
      animationsJSON: row.animationsJSON
    };
  }
}
