// Test double for the Kysely calls the custom-field and customization repos make: selectFrom / insertInto /
// updateTable / deleteFrom with where(col, op, value), orderBy, select, onDuplicateKeyUpdate. Unique keys
// mirror the migration so duplicate bugs surface as errors, like MySQL's ER_DUP_ENTRY.
type Row = Record<string, unknown>;
type Op = "=" | "<>" | "!=" | "in" | "is";
interface Cond { col: string; op: Op; value: unknown }

const UNIQUE: Record<string, string[][]> = {
  customFields: [["id"], ["churchId", "entityType", "keyName"]],
  customFieldValues: [["id"], ["churchId", "entityType", "entityId", "fieldId"]],
  churchCustomizations: [["id"], ["churchId", "packId", "version"]]
};

function matches(row: Row, conds: Cond[]): boolean {
  return conds.every(({ col, op, value }) => {
    const v = row[col];
    switch (op) {
      case "=": return v === value;
      case "<>":
      case "!=": return v !== value;
      case "in": return (value as unknown[]).includes(v);
      case "is": return value === null ? v === null || v === undefined : v === value;
      default: throw new Error(`InMemoryMembershipDb: unsupported operator ${op}`);
    }
  });
}

class Filterable {
  protected conds: Cond[] = [];
  where(col: string, op: Op, value: unknown) {
    if (typeof col !== "string") throw new Error("InMemoryMembershipDb: only where(col, op, value) is supported");
    this.conds.push({ col, op, value });
    return this;
  }
}

class Select extends Filterable {
  private cols: string[] | null = null;
  private orders: { col: string; dir: "asc" | "desc" }[] = [];
  constructor(private db: InMemoryMembershipDb, private table: string) { super(); }
  selectAll() { this.cols = null; return this; }
  select(cols: string | string[]) { this.cols = Array.isArray(cols) ? cols : [cols]; return this; }
  private take: number | null = null;
  private skip = 0;
  orderBy(col: string, dir: "asc" | "desc" = "asc") { this.orders.push({ col, dir }); return this; }
  limit(n: number) { this.take = n; return this; }
  offset(n: number) { this.skip = n; return this; }
  async execute(): Promise<Row[]> {
    this.db.log.push({ kind: "select", table: this.table });
    const rows = this.db.rows(this.table).filter((r) => matches(r, this.conds));
    rows.sort((a, b) => {
      for (const { col, dir } of this.orders) {
        const x = a[col] as string | number; const y = b[col] as string | number;
        if (x === y) continue;
        const c = x === undefined || x === null ? -1 : y === undefined || y === null ? 1 : x < y ? -1 : 1;
        return dir === "desc" ? -c : c;
      }
      return 0;
    });
    const page = rows.slice(this.skip, this.take === null ? undefined : this.skip + this.take);
    return page.map((r) => (this.cols ? Object.fromEntries(this.cols.map((c) => [c, r[c]])) : { ...r }));
  }
  async executeTakeFirst(): Promise<Row | undefined> { return (await this.execute())[0]; }
}

class Insert {
  private items: Row[] = [];
  private onDup: Row | null = null;
  constructor(private db: InMemoryMembershipDb, private table: string) {}
  values(v: Row | Row[]) { this.items = Array.isArray(v) ? v : [v]; return this; }
  onDuplicateKeyUpdate(set: Row) { this.onDup = set; return this; }
  async execute(): Promise<unknown[]> {
    this.db.log.push({ kind: "insert", table: this.table, rows: this.items.length });
    for (const item of this.items) {
      const existing = this.db.findDuplicate(this.table, item);
      if (existing) {
        if (!this.onDup) throw Object.assign(new Error(`Duplicate entry for ${this.table}`), { code: "ER_DUP_ENTRY", errno: 1062 });
        // A sql`VALUES(col)` expression takes the value this row tried to insert.
        for (const [col, v] of Object.entries(this.onDup)) {
          existing[col] = v && typeof v === "object" && typeof (v as { toOperationNode?: unknown }).toOperationNode === "function" ? item[col] : v;
        }
      } else {
        this.db.rows(this.table).push({ ...item });
      }
    }
    return [];
  }
}

class Update extends Filterable {
  private values: Row = {};
  constructor(private db: InMemoryMembershipDb, private table: string) { super(); }
  set(v: Row) { this.values = v; return this; }
  async execute(): Promise<{ numUpdatedRows: bigint }[]> {
    this.db.log.push({ kind: "update", table: this.table });
    const rows = this.db.rows(this.table).filter((r) => matches(r, this.conds));
    rows.forEach((r) => Object.assign(r, this.values));
    return [{ numUpdatedRows: BigInt(rows.length) }];
  }
}

class Delete extends Filterable {
  constructor(private db: InMemoryMembershipDb, private table: string) { super(); }
  async execute(): Promise<{ numDeletedRows: bigint }[]> {
    this.db.log.push({ kind: "delete", table: this.table });
    const all = this.db.rows(this.table);
    const keep = all.filter((r) => !matches(r, this.conds));
    const removed = all.length - keep.length;
    all.length = 0;
    all.push(...keep);
    return [{ numDeletedRows: BigInt(removed) }];
  }
}

export class InMemoryMembershipDb {
  public tables: Record<string, Row[]> = {};
  /** Every statement executed, for tests that count queries. */
  public log: { kind: "select" | "insert" | "update" | "delete"; table: string; rows?: number }[] = [];

  rows(table: string): Row[] {
    return (this.tables[table] ||= []);
  }

  findDuplicate(table: string, item: Row): Row | undefined {
    for (const key of UNIQUE[table] || [["id"]]) {
      const hit = this.rows(table).find((r) => key.every((k) => r[k] === item[k]));
      if (hit) return hit;
    }
    return undefined;
  }

  selectFrom(table: string) { return new Select(this, table); }
  insertInto(table: string) { return new Insert(this, table); }
  updateTable(table: string) { return new Update(this, table); }
  deleteFrom(table: string) { return new Delete(this, table); }

  /** Kysely-style transaction: the callback's writes are rolled back if it throws. */
  transaction() {
    return {
      execute: async <T>(fn: (trx: InMemoryMembershipDb) => Promise<T>): Promise<T> => {
        const snapshot = JSON.stringify(this.tables);
        this.transactions++;
        try {
          return await fn(this);
        } catch (e) {
          this.tables = JSON.parse(snapshot, (_k, v) => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}T/.test(v) ? new Date(v) : v));
          throw e;
        }
      }
    };
  }

  public transactions = 0;

  reset() { this.tables = {}; this.log = []; this.transactions = 0; }
}
