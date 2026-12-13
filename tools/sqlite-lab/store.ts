import assert from "node:assert/strict";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { readFileSync, writeFileSync } from "node:fs";
import { Kysely, SqliteDialect, sql } from "kysely";
import type { AttendanceDatabase } from "../../src/modules/attendance/db/DatabaseTypes.js";

export const tables = [
  "campuses",
  "services",
  "serviceTimes",
  "sessions",
  "visits",
  "visitSessions",
  "groupServiceTimes",
  "settings",
  "labelTemplates",
  "headcounts",
] as const;
type Table = (typeof tables)[number];
type Row = Record<string, string | number | null>;
export type Snapshot = Record<Table, Row[]>;
export type Store = { db: Kysely<AttendanceDatabase>; engine: "mysql" | "sqlite" };

export function bind(v: unknown): SQLInputValue {
  if (typeof v === "boolean") return Number(v);
  if (v instanceof Date) return v.toISOString().slice(0, 19).replace("T", " ");
  if (v === null || typeof v === "string" || typeof v === "number" || typeof v === "bigint") return v as SQLInputValue;
  throw new TypeError("Unsupported SQLite parameter");
}

function hydrate(row: Record<string, unknown>) {
  const result = { ...row };
  for (const [key, value] of Object.entries(result)) {
    if (key === "removed" && value != null) result[key] = Boolean(value);
    if (
      typeof value === "string" &&
      /^(visitDate|sessionDate|headcountDate|checkinTime|checkoutTime|createdDate|modifiedDate|lastSessionDate|week)$/.test(
        key,
      )
    ) {
      result[key] = new Date(value.replace(" ", "T") + (value.length === 10 ? "T00:00:00Z" : "Z"));
    }
  }
  return result;
}

export function createFile(path: string, church: string): Store {
  writeFileSync(path, "", { flag: "wx", mode: 0o600 });
  return open(path, church, true);
}

export function reopen(path: string, church: string) {
  return open(path, church, false);
}

function open(path: string, church: string, initialize: boolean): Store {
  const file = new DatabaseSync(path, { readOnly: !initialize });
  try {
    file.exec("PRAGMA foreign_keys=ON;");
    if (initialize) {
      file.exec("PRAGMA journal_mode=WAL;");
      file.exec(readFileSync(new URL("./schema.sql", import.meta.url), "utf8"));
      file.prepare("INSERT INTO owner(churchId) VALUES(?)").run(church);
    }
    assert.deepEqual(
      file
        .prepare("SELECT churchId FROM owner")
        .all()
        .map((r) => r.churchId),
      [church],
    );
    const dialect = new SqliteDialect({
      database: {
        close() {
          file.close();
        },
        prepare(query) {
          const stmt = file.prepare(query);
          return {
            reader: stmt.columns().length > 0,
            all: (args) => stmt.all(...args.map(bind)).map(hydrate),
            run: (args) => stmt.run(...args.map(bind)),
            *iterate(args) {
              for (const row of stmt.iterate(...args.map(bind))) yield hydrate(row);
            },
          };
        },
      },
    });
    return { db: new Kysely<AttendanceDatabase>({ dialect }), engine: "sqlite" };
  } catch (e) {
    file.close();
    throw e;
  }
}

// Canonical format for the ten known Attendance tables. No table names come from input.
function normalize(raw: Record<string, unknown>): Row {
  const row: Row = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v instanceof Date) {
      const value = v.toISOString().slice(0, 19).replace("T", " ");
      row[k] = /^(visitDate|sessionDate|headcountDate)$/.test(k) ? value.replace(/ 00:00:00$/, "") : value;
    } else if (typeof v === "boolean") row[k] = Number(v);
    else if (v === null || typeof v === "string" || typeof v === "number") row[k] = v as Row[string];
    else throw new TypeError("Unknown column type for " + k);
  }
  return row;
}

async function read(db: Kysely<any>, church: string): Promise<Snapshot> {
  const data = {} as Snapshot;
  for (const table of tables) {
    const rows = await db.selectFrom(table).selectAll().where("churchId", "=", church).execute();
    data[table] = rows
      .map(normalize)
      .sort((a, b) => Buffer.compare(Buffer.from(String(a.id)), Buffer.from(String(b.id))));
    for (const row of data[table]) assert.equal(row.churchId, church);
  }
  return data;
}

export function snapshot(store: Store, church: string) {
  return store.db.transaction().execute((tx) => read(tx, church));
}

export async function restoreEmpty(store: Store, church: string, data: Snapshot) {
  const db: Kysely<any> = store.db;
  await db.transaction().execute(async (tx) => {
    if (store.engine === "sqlite") {
      const owner = await tx.selectFrom("owner").selectAll().executeTakeFirstOrThrow();
      assert.equal(owner.churchId, church);
    }
    for (const table of tables) {
      assert.equal(await tx.selectFrom(table).select("id").limit(1).executeTakeFirst(), undefined, "Nonempty " + table);
      for (const row of data[table]) {
        assert.equal(row.churchId, church);
        await tx.insertInto(table).values(row).execute();
      }
    }
    if (store.engine === "sqlite") {
      assert.equal((await sql`PRAGMA foreign_key_check`.execute(tx)).rows.length, 0);
      assert.equal(
        (await sql<{ integrity_check: string }>`PRAGMA integrity_check`.execute(tx)).rows[0].integrity_check,
        "ok",
      );
    }
    assert.deepEqual(await read(tx, church), data);
  });
}
