import { sql } from "kysely";
import { demoStore } from "../../../shared/infrastructure/demo/ChurchStore.js";
import { directoryTables } from "../../../shared/infrastructure/demo/directoryTables.js";

export interface TakenPayment {
  churchId: string;
  transactionId: string;
  provider: string;
  amount: number;
  currency: string;
  /** When its gift should be on record, in milliseconds. */
  dueAt: number;
}

export type AwaitedGift = TakenPayment & { churchName: string | null };

const KIND = "awaitingGift";
const routeKey = (churchId: string, transactionId: string) => `${churchId}/${transactionId}`;
const directory = () => {
  const store = demoStore();
  return store?.sqliteDirectory ? store.directory() : undefined;
};

/**
 * Payments we took that have no gift on record yet, one short-lived row each in the shared directory. The row goes when the
 * gift is saved, so finding the missing ones reads this list and opens no church file.
 */
export class AwaitedGifts {
  static async add({ churchId, transactionId, ...details }: TakenPayment): Promise<void> {
    if (!directory()) return;
    await sql`insert into ${directoryTables.routes}(kind,routeKey,churchId,entityId)
      values(${KIND},${routeKey(churchId, transactionId)},${churchId},${JSON.stringify({ transactionId, ...details })})
      on conflict(kind,routeKey) do nothing`.execute(directory());
  }

  /** The gift is saved. Never fails, because a leftover row only causes a needless alert. */
  static async clear(churchId: string, transactionId: string): Promise<void> {
    if (!directory()) return;
    try {
      await sql`delete from ${directoryTables.routes} where kind=${KIND} and routeKey=${routeKey(churchId, transactionId)}`.execute(directory());
    } catch (e) {
      console.error(`Could not clear payment ${transactionId} for church ${churchId} from the awaited gifts:`, (e as Error).message);
    }
  }

  static async loadOverdue(now: number): Promise<AwaitedGift[]> {
    if (!directory()) return [];
    const { rows } = await sql<{ churchId: string; churchName: string | null; entityId: string }>`
      select r.churchId, c.name as churchName, r.entityId from ${directoryTables.routes} r left join churches c on c.id=r.churchId
      where r.kind=${KIND} and json_extract(r.entityId,'$.dueAt') <= ${now} order by r.churchId, r.routeKey`.execute(directory());
    return rows.map(({ churchId, churchName, entityId }) => ({ churchId, churchName, ...JSON.parse(entityId) }));
  }

  static async remove(gifts: AwaitedGift[]): Promise<void> {
    const keys = JSON.stringify(gifts.map((g) => routeKey(g.churchId, g.transactionId)));
    await sql`delete from ${directoryTables.routes} where kind=${KIND} and routeKey in (select value from json_each(${keys}))`.execute(directory());
  }
}
