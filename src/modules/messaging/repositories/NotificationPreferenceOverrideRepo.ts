import { injectable } from "inversify";
import { UniqueIdHelper } from "@churchapps/apihelper";
import { getDb } from "../db/index.js";
import { NotificationPreferenceOverride } from "../models/index.js";

@injectable()
export class NotificationPreferenceOverrideRepo {
  // Upsert on the natural key (churchId, personId, categoryKey, channel).
  public async save(model: NotificationPreferenceOverride) {
    const existing = await getDb().selectFrom("notificationPreferenceOverrides").selectAll()
      .where("churchId", "=", model.churchId)
      .where("personId", "=", model.personId)
      .where("categoryKey", "=", model.categoryKey)
      .where("channel", "=", model.channel)
      .executeTakeFirst();
    if (existing) {
      await getDb().updateTable("notificationPreferenceOverrides")
        .set({ optedIn: model.optedIn })
        .where("id", "=", existing.id).execute();
      model.id = existing.id;
      return model;
    }
    model.id = UniqueIdHelper.shortId();
    await getDb().insertInto("notificationPreferenceOverrides").values({
      id: model.id,
      churchId: model.churchId,
      personId: model.personId,
      categoryKey: model.categoryKey,
      channel: model.channel,
      optedIn: model.optedIn
    }).execute();
    return model;
  }

  public async loadForPerson(churchId: string, personId: string) {
    return getDb().selectFrom("notificationPreferenceOverrides").selectAll()
      .where("churchId", "=", churchId)
      .where("personId", "=", personId)
      .execute();
  }

  public async loadOptedOutPersonIds(churchId: string, categoryKey: string, channel: string): Promise<Set<string>> {
    const rows = await getDb().selectFrom("notificationPreferenceOverrides").select("personId")
      .where("churchId", "=", churchId).where("channel", "=", channel).where("categoryKey", "=", categoryKey)
      .where("optedIn", "=", false).execute();
    return new Set(rows.map((r) => r.personId));
  }

  public async loadByPersonIds(personIds: string[]) {
    if (!personIds || personIds.length === 0) return [];
    return getDb().selectFrom("notificationPreferenceOverrides").selectAll()
      .where("personId", "in", personIds)
      .execute();
  }

  public async delete(churchId: string, id: string) {
    await getDb().deleteFrom("notificationPreferenceOverrides")
      .where("id", "=", id).where("churchId", "=", churchId).execute();
  }

  protected rowToModel(data: NotificationPreferenceOverride): NotificationPreferenceOverride {
    return {
      id: data.id,
      churchId: data.churchId,
      personId: data.personId,
      categoryKey: data.categoryKey,
      channel: data.channel,
      optedIn: !!data.optedIn,
      updatedAt: data.updatedAt
    };
  }

  public convertToModel(data: NotificationPreferenceOverride) {
    return this.rowToModel(data);
  }

  public convertAllToModel(data: NotificationPreferenceOverride[]) {
    return data.map((d) => this.rowToModel(d));
  }
}
