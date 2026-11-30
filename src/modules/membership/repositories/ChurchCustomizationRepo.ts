import { injectable } from "inversify";
import { UniqueIdHelper } from "@churchapps/apihelper";
import { getDb } from "../db/index.js";
import { ChurchCustomization } from "../models/index.js";

// Every publish inserts a new row (version + 1), so history and rollback come for free. A pack's
// current state (enabled, sort) lives on its latest row; deletePack archives every row of the pack.
@injectable()
export class ChurchCustomizationRepo {
  // Version metadata only (no manifestJson), so finding the latest rows never reads every manifest.
  private async loadMeta(churchId: string) {
    return getDb().selectFrom("churchCustomizations")
      .select(["id", "packId", "version", "status", "enabled", "sort"])
      .where("churchId", "=", churchId)
      .execute();
  }

  private async loadOrdered(churchId: string, ids: string[]): Promise<ChurchCustomization[]> {
    if (ids.length === 0) return [];
    const rows = await getDb().selectFrom("churchCustomizations").selectAll().where("churchId", "=", churchId).where("id", "in", ids).execute();
    return rows.sort((a, b) => (Number(a.sort ?? 0) - Number(b.sort ?? 0)) || String(a.packId).localeCompare(String(b.packId)));
  }

  private static latestIds(meta: { id?: string; packId?: string; version?: number }[]): string[] {
    const latest = new Map<string, { id?: string; version?: number }>();
    for (const m of meta) {
      const cur = latest.get(m.packId);
      if (!cur || Number(m.version) > Number(cur.version)) latest.set(m.packId, m);
    }
    return [...latest.values()].map((m) => m.id);
  }

  /** Latest non-archived version of each pack, ordered by sort then packId. */
  public async loadLatestPerPack(churchId: string): Promise<ChurchCustomization[]> {
    const meta = (await this.loadMeta(churchId)).filter((m) => m.status !== "archived");
    return this.loadOrdered(churchId, ChurchCustomizationRepo.latestIds(meta));
  }

  /** Latest published version of each pack, kept only when that version is enabled. */
  public async loadActivePublished(churchId: string): Promise<ChurchCustomization[]> {
    const meta = (await this.loadMeta(churchId)).filter((m) => m.status === "published");
    const latest = new Set(ChurchCustomizationRepo.latestIds(meta));
    const ids = meta.filter((m) => latest.has(m.id) && m.enabled !== false && m.enabled !== null).map((m) => m.id);
    return this.loadOrdered(churchId, ids);
  }

  /** Newest first, a page at a time (versions accumulate with every publish). */
  public async loadHistory(churchId: string, packId: string, limit = 50, offset = 0): Promise<ChurchCustomization[]> {
    return getDb().selectFrom("churchCustomizations").selectAll()
      .where("churchId", "=", churchId).where("packId", "=", packId)
      .orderBy("version", "desc")
      .limit(limit)
      .offset(offset)
      .execute();
  }

  public async loadVersion(churchId: string, packId: string, version: number): Promise<ChurchCustomization | null> {
    return (await getDb().selectFrom("churchCustomizations").selectAll()
      .where("churchId", "=", churchId).where("packId", "=", packId).where("version", "=", version)
      .orderBy("updatedAt", "desc")
      .executeTakeFirst()) ?? null;
  }

  /** Latest non-archived row of a pack. */
  public async loadLatest(churchId: string, packId: string): Promise<ChurchCustomization | null> {
    return (await getDb().selectFrom("churchCustomizations").selectAll()
      .where("churchId", "=", churchId).where("packId", "=", packId).where("status", "<>", "archived")
      .orderBy("version", "desc")
      .executeTakeFirst()) ?? null;
  }

  /**
   * Insert the next version of a pack. Versions stay monotonic across deletes. enabled and sort carry over from
   * the previous live version; a brand-new (or previously deleted) pack starts enabled, sorted after the others.
   */
  public async publish(churchId: string, packId: string, name: string, manifestJson: string, updatedBy: string | null, sort?: number): Promise<ChurchCustomization> {
    const meta = await this.loadMeta(churchId);
    const maxVersion = meta.filter((m) => m.packId === packId).reduce((max, m) => Math.max(max, Number(m.version) || 0), 0);
    const previous = await this.loadLatest(churchId, packId);
    let nextSort = sort;
    if (nextSort === undefined || nextSort === null) {
      const live = meta.filter((m) => m.status !== "archived");
      if (previous) nextSort = previous.sort ?? 0;
      else nextSort = live.length ? Math.max(...live.map((m) => Number(m.sort) || 0)) + 1 : 0;
    }
    const row: ChurchCustomization = {
      id: UniqueIdHelper.shortId(),
      churchId,
      packId,
      name: (name || packId).slice(0, 150),
      status: "published",
      version: maxVersion + 1,
      manifestJson,
      enabled: previous ? previous.enabled !== false : true,
      sort: nextSort,
      updatedBy: updatedBy || null,
      updatedAt: new Date()
    };
    await getDb().insertInto("churchCustomizations").values(row).execute();
    return row;
  }

  /** Enable or disable a pack (its latest version). Returns the updated row, or null for an unknown pack. */
  public async setEnabled(churchId: string, packId: string, enabled: boolean): Promise<ChurchCustomization | null> {
    const latest = await this.loadLatest(churchId, packId);
    if (!latest) return null;
    await getDb().updateTable("churchCustomizations").set({ enabled: !!enabled }).where("churchId", "=", churchId).where("id", "=", latest.id).execute();
    return { ...latest, enabled: !!enabled };
  }

  /** Set each pack's sort to its index in packIds (on its latest version). */
  public async reorder(churchId: string, packIds: string[]) {
    // One metadata read for every pack instead of a full-row read per pack.
    const meta = (await this.loadMeta(churchId)).filter((m) => m.status !== "archived");
    const latestIds = new Set(ChurchCustomizationRepo.latestIds(meta));
    const latestByPack = new Map(meta.filter((m) => latestIds.has(m.id)).map((m) => [m.packId, m]));
    for (let i = 0; i < (packIds || []).length; i++) {
      const latest = latestByPack.get(packIds[i]);
      if (latest && Number(latest.sort) !== i) await getDb().updateTable("churchCustomizations").set({ sort: i }).where("churchId", "=", churchId).where("id", "=", latest.id).execute();
    }
  }

  /** Soft delete: every version of the pack is archived and disabled. History stays in the table. */
  public async deletePack(churchId: string, packId: string) {
    await getDb().updateTable("churchCustomizations").set({ status: "archived", enabled: false })
      .where("churchId", "=", churchId).where("packId", "=", packId)
      .execute();
  }

  public convertToModel(row: ChurchCustomization | null | undefined): ChurchCustomization | null {
    if (!row) return null;
    return {
      id: row.id,
      churchId: row.churchId,
      packId: row.packId,
      name: row.name,
      status: row.status,
      version: Number(row.version),
      manifestJson: row.manifestJson,
      enabled: row.enabled !== false && row.enabled !== null,
      sort: Number(row.sort ?? 0),
      updatedBy: row.updatedBy ?? null,
      updatedAt: row.updatedAt ?? null
    };
  }
}
