import { injectable } from "inversify";
import { UniqueIdHelper } from "@churchapps/apihelper";
import { getDb } from "../db/index.js";
import { NotificationPreference } from "../models/index.js";

@injectable()
export class NotificationPreferenceRepo {
  public async save(model: NotificationPreference) {
    const values = {
      personId: model.personId,
      allowPush: model.allowPush,
      emailFrequency: model.emailFrequency,
      masterMute: model.masterMute,
      quietHoursStart: model.quietHoursStart,
      quietHoursEnd: model.quietHoursEnd,
      timeZone: model.timeZone,
      allowSms: model.allowSms,
      maxPushPerDay: model.maxPushPerDay
    };
    if (model.id) {
      await getDb().updateTable("notificationPreferences").set(values).where("id", "=", model.id).where("churchId", "=", model.churchId).execute();
    } else {
      model.id = UniqueIdHelper.shortId();
      await getDb().insertInto("notificationPreferences").values({ id: model.id, churchId: model.churchId, ...values }).execute();
    }
    return model;
  }

  public async loadById(churchId: string, id: string) {
    return (await getDb().selectFrom("notificationPreferences").selectAll()
      .where("id", "=", id).where("churchId", "=", churchId).executeTakeFirst()) ?? null;
  }

  public async loadByPersonId(churchId: string, personId: string): Promise<NotificationPreference | undefined> {
    return (await getDb().selectFrom("notificationPreferences").selectAll()
      .where("churchId", "=", churchId)
      .where("personId", "=", personId)
      .executeTakeFirst()) ?? null;
  }

  public async loadByChurchId(churchId: string) {
    return getDb().selectFrom("notificationPreferences").selectAll()
      .where("churchId", "=", churchId)
      .execute();
  }

  public async delete(churchId: string, id: string) {
    await getDb().deleteFrom("notificationPreferences").where("id", "=", id).where("churchId", "=", churchId).execute();
  }

  public async loadByPersonIds(personIds: string[]) {
    if (!personIds || personIds.length === 0) return [];
    return getDb().selectFrom("notificationPreferences").selectAll()
      .where("personId", "in", personIds)
      .execute();
  }

  protected rowToModel(data: NotificationPreference): NotificationPreference {
    return {
      id: data.id,
      churchId: data.churchId,
      personId: data.personId,
      allowPush: data.allowPush,
      emailFrequency: data.emailFrequency,
      masterMute: data.masterMute,
      quietHoursStart: data.quietHoursStart,
      quietHoursEnd: data.quietHoursEnd,
      timeZone: data.timeZone,
      allowSms: data.allowSms,
      maxPushPerDay: data.maxPushPerDay
    };
  }

  public convertToModel(data: NotificationPreference) {
    return this.rowToModel(data);
  }

  public convertAllToModel(data: NotificationPreference[]) {
    return data.map((d) => this.rowToModel(d));
  }
}
