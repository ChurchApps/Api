import { UniqueIdHelper } from "@churchapps/apihelper";
import { getDb } from "../db/index.js";
import { Device } from "../models/index.js";

export class DeviceRepo {
  public async save(model: Device) {
    return model.id ? this.update(model) : this.create(model);
  }

  private async create(model: Device): Promise<Device> {
    model.id = UniqueIdHelper.shortId();
    await getDb().insertInto("devices").values({
      id: model.id,
      churchId: model.churchId,
      appName: model.appName,
      deviceId: model.deviceId,
      personId: model.personId,
      fcmToken: model.fcmToken,
      label: model.label,
      registrationDate: model.registrationDate,
      lastActiveDate: model.lastActiveDate,
      deviceInfo: model.deviceInfo,
      admId: model.admId,
      pairingCode: model.pairingCode,
      ipAddress: model.ipAddress,
      contentType: model.contentType,
      contentId: model.contentId,
      secret: model.secret
    }).execute();
    return model;
  }

  private async update(model: Device): Promise<Device> {
    let query = getDb().updateTable("devices").set({
      appName: model.appName,
      deviceId: model.deviceId,
      churchId: model.churchId,
      personId: model.personId,
      fcmToken: model.fcmToken,
      label: model.label,
      lastActiveDate: model.lastActiveDate,
      deviceInfo: model.deviceInfo,
      admId: model.admId,
      pairingCode: model.pairingCode,
      ipAddress: model.ipAddress,
      contentType: model.contentType,
      contentId: model.contentId,
      secret: model.secret
    }).where("id", "=", model.id);
    if (model.churchId) query = query.where("churchId", "=", model.churchId);
    await query.execute();
    return model;
  }

  public async loadByIds(churchId: string, ids: string[]) {
    if (!ids || ids.length === 0) return [];
    return getDb().selectFrom("devices").selectAll()
      .where("churchId", "=", churchId)
      .where("id", "in", ids)
      .execute();
  }

  public async loadByPersonId(churchId: string, personId: string) {
    return getDb().selectFrom("devices").selectAll()
      .where("churchId", "=", churchId)
      .where("personId", "=", personId)
      .execute();
  }

  public async loadById(churchId: string, id: string): Promise<Device | undefined> {
    return (await getDb().selectFrom("devices").selectAll()
      .where("id", "=", id).where("churchId", "=", churchId).executeTakeFirst()) ?? null;
  }

  public async loadByPairingCode(pairingCode: string): Promise<Device | undefined> {
    return (await getDb().selectFrom("devices").selectAll()
      .where("pairingCode", "=", pairingCode).executeTakeFirst()) ?? null;
  }

  public async claim(id: string, fields: { churchId: string; personId: string; contentType?: string; contentId?: string }) {
    await getDb().updateTable("devices").set({ ...fields, pairingCode: "", lastActiveDate: new Date() }).where("id", "=", id).execute();
  }

  public async loadByAppName(churchId: string, appName: string) {
    return getDb().selectFrom("devices").selectAll()
      .where("churchId", "=", churchId)
      .where("appName", "=", appName)
      .orderBy("lastActiveDate", "desc")
      .execute();
  }

  public async saveStatus(churchId: string, id: string, status: unknown, ipAddress?: string) {
    const update: Record<string, unknown> = { status: JSON.stringify(status ?? null), lastActiveDate: new Date() };
    if (ipAddress) update.ipAddress = ipAddress;
    await getDb().updateTable("devices").set(update)
      .where("id", "=", id).where("churchId", "=", churchId).execute();
  }

  // Merge syncRequestedAt into each device's status JSON without touching lastActiveDate (so offline screens stay offline).
  public async requestSync(churchId: string, ids: string[], requestedAt: string): Promise<number> {
    if (!ids.length) return 0;
    const rows = await this.loadByIds(churchId, ids);
    await Promise.all(rows.map((row) => {
      const prev = DeviceRepo.parseJson(row.status);
      const next = prev && typeof prev === "object" && !Array.isArray(prev)
        ? { ...(prev as Record<string, unknown>), syncRequestedAt: requestedAt }
        : { syncRequestedAt: requestedAt };
      return getDb().updateTable("devices").set({ status: JSON.stringify(next) })
        .where("id", "=", row.id).where("churchId", "=", churchId).execute();
    }));
    return rows.length;
  }

  public async loadByDeviceId(deviceId: string): Promise<Device | undefined> {
    return (await getDb().selectFrom("devices").selectAll()
      .where("deviceId", "=", deviceId).executeTakeFirst()) ?? null;
  }

  public async loadByFcmToken(churchId: string, fcmToken: string): Promise<Device | undefined> {
    return (await getDb().selectFrom("devices").selectAll()
      .where("fcmToken", "=", fcmToken).where("churchId", "=", churchId).executeTakeFirst()) ?? null;
  }

  public async loadByWebPushEndpointInChurch(churchId: string, endpoint: string): Promise<Device | undefined> {
    return (await getDb().selectFrom("devices").selectAll()
      .where("churchId", "=", churchId)
      .where("fcmToken", "like", DeviceRepo.webPushEndpointPattern(endpoint))
      .orderBy("lastActiveDate", "desc")
      .executeTakeFirst()) ?? null;
  }

  public async loadByChurchId(churchId: string) {
    return getDb().selectFrom("devices").selectAll()
      .where("churchId", "=", churchId)
      .orderBy("lastActiveDate", "desc")
      .execute();
  }

  public async loadForPerson(churchId: string, personId: string) {
    return getDb().selectFrom("devices").selectAll()
      .where("churchId", "=", churchId)
      .where("personId", "=", personId)
      .execute();
  }

  public async deleteByFcmToken(fcmToken: string) {
    await getDb().deleteFrom("devices").where("fcmToken", "=", fcmToken).execute();
  }

  public async deleteByWebPushEndpoint(endpoint: string) {
    const escaped = DeviceRepo.escapeLike(endpoint);
    await getDb().deleteFrom("devices")
      .where("fcmToken", "like", `webpush:{"endpoint":"${escaped}"%`)
      .execute();
  }

  private static parseJson(value: unknown) {
    if (value === null || value === undefined) return null;
    if (typeof value !== "string") return value;
    try {
      return JSON.parse(value);
    } catch {
      return null;
    }
  }

  public static escapeLike(value: string) {
    return value.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_").replace(/"/g, "\\\"");
  }

  private static webPushEndpointPattern(endpoint: string) {
    return `webpush:{"endpoint":"${DeviceRepo.escapeLike(endpoint)}","keys"%`;
  }

  public async deleteByWebPushEndpointExceptId(churchId: string, endpoint: string, keepId: string) {
    await getDb().deleteFrom("devices")
      .where("churchId", "=", churchId)
      .where("id", "!=", keepId)
      .where("fcmToken", "like", DeviceRepo.webPushEndpointPattern(endpoint))
      .execute();
  }

  public async delete(churchId: string, id: string) {
    await getDb().deleteFrom("devices").where("id", "=", id).where("churchId", "=", churchId).execute();
  }

  public convertToModel(_churchId: string, data: Device): Device {
    if (!data) return null;
    return this.rowToModel(data);
  }

  public convertAllToModel(_churchId: string, data: Device[]): Device[] {
    if (!data) return [];
    return (Array.isArray(data) ? data : []).map((d) => this.rowToModel(d));
  }

  protected rowToModel(row: Device): Device {
    return {
      id: row.id,
      appName: row.appName,
      deviceId: row.deviceId,
      churchId: row.churchId,
      personId: row.personId,
      fcmToken: row.fcmToken,
      label: row.label,
      registrationDate: row.registrationDate,
      lastActiveDate: row.lastActiveDate,
      deviceInfo: row.deviceInfo,
      admId: row.admId,
      pairingCode: row.pairingCode,
      ipAddress: row.ipAddress,
      contentType: row.contentType,
      contentId: row.contentId,
      status: DeviceRepo.parseJson(row.status)
    };
  }
}
