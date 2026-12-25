import { injectable } from "inversify";
import { UniqueIdHelper } from "@churchapps/apihelper";
import { getDb } from "../db/index.js";
import { DeviceContent } from "../models/index.js";

@injectable()
export class DeviceContentRepo {
  public async save(model: DeviceContent) {
    const values = {
      deviceId: model.deviceId,
      contentType: model.contentType,
      contentId: model.contentId
    };
    if (model.id) {
      await getDb().updateTable("deviceContents").set(values).where("id", "=", model.id).where("churchId", "=", model.churchId).execute();
    } else {
      model.id = UniqueIdHelper.shortId();
      await getDb().insertInto("deviceContents").values({ id: model.id, churchId: model.churchId, ...values }).execute();
    }
    return model;
  }

  public async loadByDeviceId(churchId: string, deviceId: string) {
    return getDb().selectFrom("deviceContents").selectAll()
      .where("churchId", "=", churchId)
      .where("deviceId", "=", deviceId)
      .execute();
  }

  public async deleteByDeviceId(churchId: string, deviceId: string) {
    await getDb().deleteFrom("deviceContents")
      .where("deviceId", "=", deviceId)
      .where("churchId", "=", churchId)
      .execute();
  }

  public async delete(churchId: string, id: string) {
    await getDb().deleteFrom("deviceContents").where("id", "=", id).where("churchId", "=", churchId).execute();
  }

  public async load(churchId: string, id: string) {
    return (await getDb().selectFrom("deviceContents").selectAll().where("id", "=", id).where("churchId", "=", churchId).executeTakeFirst()) ?? null;
  }

  public async loadAll(churchId: string) {
    return getDb().selectFrom("deviceContents").selectAll().where("churchId", "=", churchId).execute();
  }

  protected rowToModel(row: DeviceContent): DeviceContent {
    return {
      id: row.id,
      churchId: row.churchId,
      deviceId: row.deviceId,
      contentType: row.contentType,
      contentId: row.contentId
    };
  }
}
