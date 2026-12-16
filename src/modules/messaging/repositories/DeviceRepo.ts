import { createHash } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { sql, type ExpressionBuilder, type Kysely } from "kysely";
import { KyselyPool } from "../../../shared/infrastructure/KyselyPool.js";
import { UniqueIdHelper } from "@churchapps/apihelper";
import { demoStore } from "../../../shared/infrastructure/demo/ChurchStore.js";
import { getDb } from "../db/index.js";
import type { MessagingDatabase } from "../db/DatabaseTypes.js";
import { Device } from "../models/index.js";

import { findOwnedRoute, inDirectory, ownedRouteKey, releaseOwnedRoute, replaceOwnedRoute, reserveOwnedRoute, withActiveOwnedChurch } from "../../../shared/infrastructure/demo/ownedRoutes.js";

const screenTransaction = new AsyncLocalStorage<Kysely<unknown>>();

function screenDirectory<T>(action: () => Promise<T>) {
  return inDirectory(() => {
    const db = screenTransaction.getStore();
    return db ? KyselyPool.withDatabases(new Map([["membership", db], ["messaging", db]]), action) : action();
  });
}

function withSqliteScreenTransaction<T>(action: () => Promise<T>) {
  const store = demoStore();
  const messaging = store.directory("messaging");
  return inDirectory(() => store.directory().transaction().execute((db) => screenTransaction.run(db, () =>
    KyselyPool.withDatabases(new Map([["membership", db as Kysely<unknown>], ["messaging", messaging]]), action))));
}

async function lockOwnedDevice<T>(deviceId: string, action: (afterCommit: (work: () => Promise<void>) => Promise<void>) => Promise<T>): Promise<T> {
  const store = demoStore();
  if (store.sqliteDirectory) {
    const cleanups: (() => Promise<void>)[] = [];
    const result = await withSqliteScreenTransaction(() => action(async (work) => { cleanups.push(work); }));
    for (const cleanup of cleanups) await withSqliteScreenTransaction(cleanup);
    return result;
  }
  const name = createHash("sha256").update("demo-screen:" + ownedRouteKey(deviceId)).digest("hex");
  const messagingDb = store.directory("messaging");
  return inDirectory(() => store.directory().connection().execute(async (db) => {
    const { rows } = await sql<{ acquired: number }>`SELECT GET_LOCK(${name}, 5) AS acquired`.execute(db);
    if (Number(rows[0]?.acquired) !== 1) throw new Error("Demo screen is busy");
    try {
      return await KyselyPool.withDatabases(new Map([["membership", db], ["messaging", messagingDb]]), () => action((work) => work()));
    } finally {
      await sql`SELECT RELEASE_LOCK(${name})`.execute(db);
    }
  }));
}

async function devicesIncludingScreens<T extends { id?: string; secret?: string; deviceId?: string }>(church: string, query: () => Promise<T[]>) {
  const store = demoStore();
  if (!(await store?.assigned(church))) return query();
  const local = await store.run(church, query);
  if (await store.owns(church)) {
    const available = await Promise.all(local.map(async (row) => {
      if (!row.secret || !row.deviceId) return true;
      const route = await findOwnedRoute("device", row.deviceId);
      return route?.churchId === church && route.entityId === row.id;
    }));
    return local.filter((_, index) => available[index]);
  }
  const shared = await screenDirectory(query);
  const ids = new Set(local.map((row) => row.id));
  return [...local, ...shared.filter((row) => row.secret && !ids.has(row.id))];
}

async function deviceWrite<T>(church: string, id: string, work: () => Promise<T>) {
  const store = demoStore();
  if (store?.sqliteDirectory && (!church || church === "0")) return screenDirectory(work);
  if (!church || !(await store?.assigned(church))) return work();
  if (await store.owns(church)) return withActiveOwnedChurch(church, work);
  const screen = await screenDirectory(() => getDb().selectFrom("devices").select("id")
    .where("churchId", "=", church).where("id", "=", id).where("secret", "is not", null).executeTakeFirst());
  return screen ? screenDirectory(work) : store.run(church, work);
}

export class DeviceRepo {
  public async save(model: Device) {
    if (demoStore() && model.secret && model.deviceId) {
      const saved = await this.saveScreen(model);
      if (!saved) throw new Error("Demo screen changed during enrollment");
      return saved;
    }
    return model.id ? this.update(model) : this.create(model);
  }

  private async create(model: Device, transfer = false): Promise<Device> {
    model.id = model.id || UniqueIdHelper.shortId();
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
      secret: model.secret,
      ...(transfer ? { status: model.status } : {})
    }).execute();
    return model;
  }

  private async update(model: Device): Promise<Device> {
    return deviceWrite(model.churchId, model.id, async () => {
      if (demoStore()?.current()?.owned) {
        const screen = await this.loadScreenAt(model.churchId, model.id);
        if (screen) {
          await this.updateOnCurrentBackend({ ...model, deviceId: screen.deviceId, pairingCode: screen.pairingCode });
          return model;
        }
      }
      return this.updateOnCurrentBackend(model);
    });
  }

  private async updateOnCurrentBackend(model: Device, previousChurch = model.churchId, transfer = false): Promise<Device> {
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
      secret: model.secret,
      ...(transfer ? { status: model.status } : {})
    }).where("id", "=", model.id);
    if (previousChurch) query = query.where("churchId", "=", previousChurch);
    await query.execute();
    return model;
  }

  private async saveScreen(model: Device, expectedCode?: string): Promise<Device | undefined> {
    const store = demoStore();
    const key = ownedRouteKey(model.deviceId);
    const source = await findOwnedRoute("device", key);
    const targetOwned = await store.owns(model.churchId);
    if (source && !await store.owns(source.churchId)) throw new Error("Demo screen assignment changed");
    return lockOwnedDevice(key, async (afterCommit) => {
      const currentRoute = await findOwnedRoute("device", key);
      if (currentRoute?.churchId !== source?.churchId || currentRoute?.entityId !== source?.entityId) return;
      const original = source
        ? await withActiveOwnedChurch(source.churchId, () => this.loadScreenAt(source.churchId, source.entityId))
        : await screenDirectory(() => getDb().selectFrom("devices").selectAll()
          .where("deviceId", "=", model.deviceId).executeTakeFirst());
      if (source && ownedRouteKey(original?.deviceId) !== key) throw new Error("Demo screen route does not match its device");
      if (model.id && (!original || original.id !== model.id)) return;
      if (expectedCode && (!original || ownedRouteKey(original.pairingCode) !== ownedRouteKey(expectedCode)
        || !(new Date(original.lastActiveDate).getTime() > Date.now() - 15 * 60 * 1000))) return;
      if (!model.id && original) return;
      model.id = model.id || UniqueIdHelper.shortId();
      const target = { churchId: model.churchId, entityId: model.id };
      const oldPairing = source && original?.pairingCode;
      if (targetOwned && model.pairingCode) await reserveOwnedRoute("pairing", model.pairingCode, target);

      if (source?.churchId === (targetOwned ? model.churchId : undefined)) {
        const write = () => original ? this.updateOnCurrentBackend(model, original.churchId) : this.create(model);
        if (targetOwned) await withActiveOwnedChurch(model.churchId, write);
        else await screenDirectory(write);
      } else {
        // Publish the destination before switching the pointer. A retry can reuse an unpublished copy.
        const write = async () => {
          const row = await getDb().selectFrom("devices").selectAll().where("id", "=", model.id).executeTakeFirst();
          if (!row) return this.create({ ...original, ...model }, true);
          if (ownedRouteKey(row.deviceId) !== key) throw new Error("Demo screen destination ID is in use");
          return this.updateOnCurrentBackend({ ...original, ...model }, row.churchId, true);
        };
        if (targetOwned) {
          await withActiveOwnedChurch(model.churchId, write);
          if (source) await replaceOwnedRoute("device", key, source, target);
          else await reserveOwnedRoute("device", key, target);
        } else {
          await screenDirectory(write);
          await releaseOwnedRoute("device", key, source);
        }
        if (source) {
          await afterCommit(async () => {
            if (store.sqliteDirectory) {
              const owner = await findOwnedRoute("device", key);
              if (owner?.churchId === source.churchId && owner.entityId === source.entityId) return;
            }
            await withActiveOwnedChurch(source.churchId, () => this.removeScreen(source.churchId, source.entityId));
          });
        } else if (original) {
          await screenDirectory(() => this.removeScreen(original.churchId, original.id));
        }
      }

      if (oldPairing && (source.churchId !== target.churchId || ownedRouteKey(oldPairing) !== ownedRouteKey(model.pairingCode))) {
        await releaseOwnedRoute("pairing", oldPairing, source);
      }
      return model;
    });
  }

  private loadScreenAt(churchId: string, id: string) {
    return getDb().selectFrom("devices").selectAll()
      .where("churchId", "=", churchId).where("id", "=", id).where("secret", "is not", null).executeTakeFirst();
  }

  private removeScreen(churchId: string, id: string) {
    return getDb().deleteFrom("devices").where("id", "=", id)
      .where("churchId", churchId == null ? "is" : "=", churchId ?? null).execute();
  }

  private async loadOwnedScreen(kind: "device" | "pairing", value: string) {
    const route = await findOwnedRoute(kind, value);
    if (!route) return { routed: false };
    const store = demoStore();
    if (!await store.owns(route.churchId)) return { routed: false };
    const row = await withActiveOwnedChurch(route.churchId, () => this.loadScreenAt(route.churchId, route.entityId));
    const key = kind === "device" ? row?.deviceId : row?.pairingCode;
    if (!row || ownedRouteKey(key) !== ownedRouteKey(value)) return { routed: kind === "device" };
    if (kind === "pairing") {
      const device = await findOwnedRoute("device", row.deviceId);
      if (device?.churchId !== route.churchId || device.entityId !== route.entityId) return { routed: false };
    }
    return { routed: true, row };
  }

  public async loadByIds(churchId: string, ids: string[]) {
    if (!ids || ids.length === 0) return [];
    return devicesIncludingScreens(churchId, () => getDb().selectFrom("devices").selectAll()
      .where("churchId", "=", churchId)
      .where("id", "in", ids)
      .execute());
  }

  public async loadByPersonId(churchId: string, personId: string) {
    return devicesIncludingScreens(churchId, () => getDb().selectFrom("devices").selectAll()
      .where("churchId", "=", churchId)
      .where("personId", "=", personId)
      .execute());
  }

  public async loadById(churchId: string, id: string): Promise<Device | undefined> {
    if (await demoStore()?.assigned(churchId)) return (await this.loadByIds(churchId, [id]))[0] ?? null;
    return (await getDb().selectFrom("devices").selectAll()
      .where("id", "=", id).where("churchId", "=", churchId).executeTakeFirst()) ?? null;
  }

  public async loadByPairingCode(pairingCode: string): Promise<Device | undefined> {
    const result = await this.loadOwnedScreen("pairing", pairingCode);
    if (result.routed) return result.row ?? null;
    const row = await screenDirectory(() => getDb().selectFrom("devices").selectAll()
      .where("pairingCode", "=", pairingCode).executeTakeFirst());
    if (row && (await findOwnedRoute("device", row.deviceId))) return null;
    return row ?? null;
  }

  public async claim(id: string, fields: { churchId: string; personId: string; contentType?: string; contentId?: string }, existing: Device) {
    const update = { ...fields, pairingCode: "", lastActiveDate: new Date() };
    if (demoStore() && existing.secret && existing.deviceId) {
      return Boolean(await this.saveScreen({ ...existing, ...update }, existing.pairingCode));
    }
    const result = await screenDirectory(() => getDb().updateTable("devices").set(update)
      .where("id", "=", id).where("pairingCode", "=", existing.pairingCode).executeTakeFirst());
    return Number(result?.numUpdatedRows) > 0;
  }

  public async loadByAppName(churchId: string, appName: string) {
    return devicesIncludingScreens(churchId, () => getDb().selectFrom("devices").selectAll()
      .where("churchId", "=", churchId)
      .where("appName", "=", appName)
      .orderBy("lastActiveDate", "desc")
      .execute());
  }

  public async saveStatus(churchId: string, id: string, status: unknown, ipAddress?: string) {
    const update: Record<string, unknown> = { status: JSON.stringify(status ?? null), lastActiveDate: new Date() };
    if (ipAddress) update.ipAddress = ipAddress;
    const nullChurch = demoStore()?.sqliteDirectory && churchId == null;
    await deviceWrite(churchId, id, () => getDb().updateTable("devices").set(update)
      .where("id", "=", id).where("churchId", nullChurch ? "is" : "=", nullChurch ? null : churchId).execute());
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
      return deviceWrite(churchId, row.id, () => getDb().updateTable("devices").set({ status: JSON.stringify(next) })
        .where("id", "=", row.id).where("churchId", "=", churchId).execute());
    }));
    return rows.length;
  }

  public async loadByDeviceId(deviceId: string): Promise<Device | undefined> {
    const result = await this.loadOwnedScreen("device", deviceId);
    if (result.routed) return result.row ?? null;
    const lookup = () => getDb().selectFrom("devices").selectAll().where("deviceId", "=", deviceId).executeTakeFirst();
    const store = demoStore();
    if (store?.sqliteDirectory) {
      const local = store.current()?.sqlite ? await lookup() : null;
      return local && !local.secret ? local : (await screenDirectory(lookup)) ?? null;
    }
    const local = await lookup();
    if (local || !store?.current()?.sqlite) return local ?? null;
    const shared = await screenDirectory(lookup);
    return shared?.secret ? shared : null;
  }

  public async loadByFcmToken(churchId: string, fcmToken: string): Promise<Device | undefined> {
    const query = getDb().selectFrom("devices").selectAll().where("fcmToken", "=", fcmToken).where("churchId", "=", churchId);
    if (await demoStore()?.owns(churchId)) return (await devicesIncludingScreens(churchId, () => query.execute()))[0] ?? null;
    return (await query.executeTakeFirst()) ?? null;
  }

  public async loadByWebPushEndpointInChurch(churchId: string, endpoint: string): Promise<Device | undefined> {
    const query = getDb().selectFrom("devices").selectAll()
      .where("churchId", "=", churchId)
      .where((eb) => DeviceRepo.webPushEndpointMatch(eb, DeviceRepo.webPushEndpointPattern(endpoint)))
      .orderBy("lastActiveDate", "desc");
    if (await demoStore()?.owns(churchId)) return (await devicesIncludingScreens(churchId, () => query.execute()))[0] ?? null;
    return (await query.executeTakeFirst()) ?? null;
  }

  public async loadByChurchId(churchId: string) {
    return devicesIncludingScreens(churchId, () => getDb().selectFrom("devices").selectAll()
      .where("churchId", "=", churchId)
      .orderBy("lastActiveDate", "desc")
      .execute());
  }

  public async loadForPerson(churchId: string, personId: string) {
    return devicesIncludingScreens(churchId, () => getDb().selectFrom("devices").selectAll()
      .where("churchId", "=", churchId)
      .where("personId", "=", personId)
      .execute());
  }

  public async deleteByFcmToken(fcmToken: string) {
    const remove = () => getDb().deleteFrom("devices").where("fcmToken", "=", fcmToken).execute();
    const store = demoStore();
    if (!store?.sqliteDirectory || store.current()?.sqlite) await remove();
    else await this.deleteFromDirectoryAndChurches(remove);
  }

  public async deleteByWebPushEndpoint(endpoint: string) {
    const escaped = DeviceRepo.escapeLike(endpoint);
    const remove = () => getDb().deleteFrom("devices")
      .where((eb) => DeviceRepo.webPushEndpointMatch(eb, `webpush:{"endpoint":"${escaped}"%`)).execute();
    if (demoStore()?.sqliteDirectory) await this.deleteFromDirectoryAndChurches(remove);
    else await remove();
  }

  private async deleteFromDirectoryAndChurches(remove: () => Promise<unknown>) {
    const store = demoStore();
    await screenDirectory(remove);
    const churches = await store.sqliteChurches(true, true);
    for (let i = 0; i < churches.length; i += 3) {
      await Promise.all(churches.slice(i, i + 3).map((churchId) => withActiveOwnedChurch(churchId, remove)));
    }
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

  private static webPushEndpointMatch(eb: ExpressionBuilder<MessagingDatabase, "devices">, pattern: string) {
    return demoStore()?.sqliteDirectory ? sql<boolean>`fcmToken LIKE ${pattern} ESCAPE ${"\\"}` : eb("fcmToken", "like", pattern);
  }

  public async deleteByWebPushEndpointExceptId(churchId: string, endpoint: string, keepId: string) {
    await getDb().deleteFrom("devices")
      .where("churchId", "=", churchId)
      .where("id", "!=", keepId)
      .where((eb) => DeviceRepo.webPushEndpointMatch(eb, DeviceRepo.webPushEndpointPattern(endpoint)))
      .execute();
  }

  public async delete(churchId: string, id: string) {
    const store = demoStore();
    const device = await store?.owns(churchId) ? await this.loadById(churchId, id) : null;
    if (device?.secret && device.deviceId) {
      await lockOwnedDevice(device.deviceId, async (afterCommit) => {
        const route = await findOwnedRoute("device", device.deviceId);
        if (route?.churchId !== churchId || route.entityId !== id) return;
        const remove = () => withActiveOwnedChurch(churchId, () => this.removeScreen(churchId, id)).then((): void => {});
        if (!store.sqliteDirectory) await remove();
        await releaseOwnedRoute("device", device.deviceId, route);
        await releaseOwnedRoute("pairing", device.pairingCode, route);
        if (store.sqliteDirectory) {
          await afterCommit(async () => {
            const owner = await findOwnedRoute("device", device.deviceId);
            if (owner?.churchId !== churchId || owner.entityId !== id) await remove();
          });
        }
      });
    } else {
      await deviceWrite(churchId, id, () => this.removeScreen(churchId, id));
    }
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
