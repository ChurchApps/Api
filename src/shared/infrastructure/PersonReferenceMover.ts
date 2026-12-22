import type { Kysely, RawBuilder, SqlBool } from "kysely";
import type { DynamicDatabase } from "./KyselyPool.js";

export interface PersonMerge {
  churchId: string;
  winnerId: string;
  loserId: string;
  winnerName: string;
  loserName: string;
}

type Where = Record<string, string>;

const DELETE_BATCH = 200;

/** Repoints one module's columns from the removed person of a merge to the kept one, and counts the rows. */
export class PersonReferenceMover {
  public readonly moved: Record<string, number> = {};
  public readonly dropped: Record<string, number> = {};

  constructor(private db: Kysely<DynamicDatabase>, private merge: PersonMerge) {}

  // `set` adds columns that change with the reference, such as a stored name. `only` limits it to some of the rows.
  public async move(table: string, column: string, where: Where = {}, set: Where = {}, only?: RawBuilder<SqlBool>) {
    let query = this.db.updateTable(table).set({ [column]: this.merge.winnerId, ...set })
      .where("churchId", "=", this.merge.churchId).where(column, "=", this.merge.loserId);
    for (const [key, value] of Object.entries(where)) query = query.where(key, "=", value);
    if (only) query = query.where(only);
    const result = await query.executeTakeFirst();
    this.count(this.moved, table, Number(result?.numUpdatedRows ?? 0));
  }

  // Where both people have a row with the same `keys`, the kept person's wins and the other is deleted. No keys
  // means one row per person. Returns the pairs so a caller can carry something over first.
  public async moveUnique<T extends { id: string }>(table: string, column: string, keys: string[], where: Where = {}, onDuplicate?: (kept: T, dropped: T) => Promise<void>, only?: RawBuilder<SqlBool>) {
    const { churchId, winnerId, loserId } = this.merge;
    let query = this.db.selectFrom(table).selectAll().where("churchId", "=", churchId).where(column, "in", [winnerId, loserId]);
    for (const [key, value] of Object.entries(where)) query = query.where(key, "=", value);
    if (only) query = query.where(only);
    const rows = await query.execute() as (T & Record<string, unknown>)[];
    const keyOf = (row: Record<string, unknown>) => JSON.stringify(keys.map((k) => (row[k] instanceof Date ? (row[k] as Date).getTime() : row[k] ?? null)));
    const kept = new Map(rows.filter((r) => r[column] === winnerId).map((r) => [keyOf(r), r]));
    const duplicates: string[] = [];
    for (const row of rows.filter((r) => r[column] === loserId)) {
      const existing = kept.get(keyOf(row));
      if (existing) {
        await onDuplicate?.(existing, row);
        duplicates.push(row.id);
      } else kept.set(keyOf(row), row);
    }
    await this.drop(table, duplicates);
    await this.move(table, column, where, {}, only);
  }

  public async drop(table: string, ids: string[]) {
    for (let i = 0; i < ids.length; i += DELETE_BATCH) {
      await this.db.deleteFrom(table).where("churchId", "=", this.merge.churchId).where("id", "in", ids.slice(i, i + DELETE_BATCH)).execute();
    }
    this.count(this.dropped, table, ids.length);
  }

  public counts() {
    return { moved: this.moved, dropped: this.dropped };
  }

  private count(target: Record<string, number>, table: string, rows: number) {
    if (rows > 0) target[table] = (target[table] || 0) + rows;
  }
}

export type PersonMergeCounts = ReturnType<PersonReferenceMover["counts"]>;
