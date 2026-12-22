import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { Kysely, SqliteDialect } from "kysely";

// An in-memory SQLite database behind Kysely, for running a repo's real SQL. Key violations carry the code the church
// store and MySQL report. Set fail to make the statements it matches throw.
export function sqliteDb(schema: string) {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(schema);
  const state: { fail: ((sql: string) => boolean) | null } = { fail: null };
  const run = <T>(text: string, action: () => T): T => {
    if (state.fail?.(text)) throw new Error("storage timed out");
    try {
      return action();
    } catch (e) {
      if (/UNIQUE constraint failed/.test((e as Error).message)) throw Object.assign(new Error("Duplicate entry"), { code: "ER_DUP_ENTRY" });
      throw e;
    }
  };
  // SQLite cannot bind booleans or undefined; mysql2 writes them as 0/1 and NULL.
  const bind = (params: readonly unknown[]) => params.map((p) => (typeof p === "boolean" ? Number(p) : p === undefined ? null : p instanceof Date ? p.toISOString() : p) as SQLInputValue);
  const db = new Kysely<unknown>({
    dialect: new SqliteDialect({
      database: {
        close: () => sqlite.close(),
        prepare: (text: string) => {
          const statement = sqlite.prepare(text);
          return {
            reader: statement.columns().length > 0,
            all: (params) => run(text, () => statement.all(...bind(params))),
            run: (params) => run(text, () => statement.run(...bind(params))),
            iterate: (params) => statement.iterate(...bind(params))
          };
        }
      }
    })
  });
  const rows = (table: string) => sqlite.prepare(`SELECT * FROM ${table}`).all().map((r) => ({ ...r })) as Record<string, string | number | null>[];
  return { db, sqlite, state, rows };
}
