import { UniqueIdHelper } from "@churchapps/apihelper";
import { getDb } from "../db/index.js";
import { EventTemplate } from "../models/index.js";
import { injectable } from "inversify";

@injectable()
export class EventTemplateRepo {
  public async save(model: EventTemplate) {
    const values = {
      name: model.name,
      title: model.title,
      description: model.description,
      durationMinutes: model.durationMinutes,
      visibility: model.visibility,
      roomIds: model.roomIds,
      resourcesJson: model.resourcesJson
    };
    if (model.id) {
      await getDb().updateTable("eventTemplates").set(values).where("id", "=", model.id).where("churchId", "=", model.churchId).execute();
    } else {
      model.id = UniqueIdHelper.shortId();
      await getDb().insertInto("eventTemplates").values({ id: model.id, churchId: model.churchId, ...values }).execute();
    }
    return model;
  }

  public async delete(churchId: string, id: string) {
    await getDb().deleteFrom("eventTemplates").where("id", "=", id).where("churchId", "=", churchId).execute();
  }

  public async load(churchId: string, id: string): Promise<EventTemplate | undefined> {
    return (await getDb().selectFrom("eventTemplates").selectAll().where("id", "=", id).where("churchId", "=", churchId).executeTakeFirst()) ?? null;
  }

  public async loadAll(churchId: string): Promise<EventTemplate[]> {
    return getDb().selectFrom("eventTemplates").selectAll().where("churchId", "=", churchId).orderBy("name").execute();
  }

  public convertToModel(_churchId: string, data: EventTemplate) { return data; }
  public convertAllToModel(_churchId: string, data: EventTemplate[]) { return data || []; }
}
