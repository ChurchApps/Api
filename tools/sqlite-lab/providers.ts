import { lstatSync } from "node:fs";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createPool } from "mysql2";
import { CompiledQuery, Kysely, MysqlDialect, SqliteDialect } from "kysely";
import { KyselyPool } from "../../src/shared/infrastructure/KyselyPool.js";
import { withAttendanceDb } from "../../src/modules/attendance/db/context.js";
import { ident, modules, type Layout } from "./bundle.js";
import { localOptions } from "./mysql.js";
import { bind } from "./store.js";

function sqliteModule(path: string, church: string, layout: Layout, module: string) {
  // One local connection per module so each can resolve its own settings, campuses and playlists.
  assert(lstatSync(path).isFile(), "Missing church database");
  const file = new DatabaseSync(path, { enableForeignKeyConstraints: true });
  try {
    assert.equal(file.prepare("SELECT churchId FROM labManifest").get()?.churchId, church);
    file.exec("PRAGMA busy_timeout=2500; PRAGMA journal_mode=WAL;");
    file.function("NOW", () => new Date().toISOString().slice(0, 19).replace("T", " "));
    for (const t of layout.tables.filter((t) => t.module === module && t.name !== t.physical)) {
      const view = ident(t.name),
        table = ident(t.physical);
      const cols = t.columns.map((c) => ident(c.name));
      file.exec(`CREATE TEMP VIEW ${view} AS SELECT * FROM ${table};
        CREATE TEMP TRIGGER ins_${t.name} INSTEAD OF INSERT ON ${view}
        BEGIN INSERT INTO ${table} VALUES (${cols.map((c) => "NEW." + c).join(",")}); END;
        CREATE TEMP TRIGGER upd_${t.name} INSTEAD OF UPDATE ON ${view}
        BEGIN UPDATE ${table} SET ${cols.map((c) => c + "=NEW." + c).join(",")} WHERE id=OLD.id; END;
        CREATE TEMP TRIGGER del_${t.name} INSTEAD OF DELETE ON ${view}
        BEGIN DELETE FROM ${table} WHERE id=OLD.id; END;`);
    }
    const dialect = new SqliteDialect({
      database: {
        close: () => file.close(),
        prepare(query) {
          const stmt = file.prepare(query);
          const fields = stmt.columns().map((col) => ({
            key: col.name,
            kind: layout.tables.find((t) => t.physical === col.table)?.columns.find((c) => c.name === col.column)?.kind,
          }));
          function hydrate(row: Record<string, unknown>) {
            const result = { ...row };
            for (const { key, kind } of fields) {
              const v = result[key];
              if (v == null) continue;
              if (kind === "bit") result[key] = Boolean(v);
              if (kind === "json") result[key] = JSON.parse(String(v));
              if (["datetime", "timestamp", "date"].includes(kind || "")) {
                result[key] = new Date(String(v).replace(" ", "T") + (String(v).length === 10 ? "T00:00:00Z" : "Z"));
              }
            }
            return result;
          }
          return {
            reader: fields.length > 0,
            all: (args) => stmt.all(...args.map(bind)).map(hydrate),
            run: (args) => stmt.run(...args.map(bind)),
            *iterate(args) {
              for (const row of stmt.iterate(...args.map(bind))) yield hydrate(row);
            },
          };
        },
      },
    });
    return new Kysely<any>({ dialect });
  } catch (e) {
    file.close();
    throw e;
  }
}

function mysqlModule(database: string, readOnly = true) {
  const pool = createPool({
    ...localOptions(),
    database,
    connectionLimit: 1,
    timezone: "Z",
    charset: "utf8mb4",
    typeCast(field, next) {
      if (field.type === "BIT" && field.length === 1) {
        const bytes = field.buffer();
        return bytes === null ? null : bytes[0] === 1;
      }
      return next();
    },
  });
  return new Kysely<any>({
    dialect: new MysqlDialect({
      pool,
      onCreateConnection: async (conn) => {
        if (readOnly) await conn.executeQuery(CompiledQuery.raw("SET SESSION TRANSACTION READ ONLY"));
      },
    }),
  });
}

export async function scoped<T>(
  layout: Layout,
  church: string,
  path: string | null,
  action: () => Promise<T>,
  localLogin = false,
) {
  const all = new Map<string, Kysely<any>>();
  try {
    for (const name of modules) {
      const db =
        localLogin && name === "membership"
          ? mysqlModule(name, false)
          : path
            ? sqliteModule(path, church, layout, name)
            : mysqlModule(name);
      all.set(name, db);
      // Force initialization even for idle modules so Kysely owns and closes each file.
      await db.selectNoFrom((eb) => eb.val(1).as("ready")).execute();
    }
    return await KyselyPool.withDatabases(all, () =>
      withAttendanceDb(
        {
          db: all.get("attendance")!,
          engine: path ? "sqlite" : "mysql",
        },
        action,
      ),
    );
  } finally {
    await Promise.all([...all.values()].map((db) => db.destroy()));
  }
}
