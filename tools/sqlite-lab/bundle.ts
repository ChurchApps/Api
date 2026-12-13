import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import type { Connection, RowDataPacket } from "mysql2/promise";

export const modules = ["membership", "attendance", "content", "doing", "giving", "messaging"];
export type Cell = string | number | null;
export type Rows = Cell[][];
export type Snapshot = Map<string, Rows>;
export interface Column {
  name: string;
  kind: string;
  required: number;
  pk: number;
}
export interface Table {
  module: string;
  name: string;
  key: string;
  physical: string;
  columns: Column[];
}
export interface Layout {
  tables: Table[];
  indexes: { key: string; idx: string; uniqueKey: number; cols: string }[];
}
export function ident(name: string) {
  assert.match(name, /^[a-zA-Z_][a-zA-Z_0-9]*$/);
  return "`" + name + "`";
}
export function qualified(t: Table) {
  return ident(t.module) + "." + ident(t.name);
}

export async function discover(db: Connection): Promise<Layout> {
  const [columns] = await db.query<RowDataPacket[]>(
    `
    SELECT c.table_schema AS modName,c.table_name AS tbl,c.column_name AS name,c.data_type AS kind,
      c.is_nullable='NO' AS required,c.column_key='PRI' AS pk, t.engine AS engine
    FROM information_schema.columns c JOIN information_schema.tables t
    ON c.table_schema=t.table_schema AND c.table_name=t.table_name
    WHERE c.table_schema IN (?) AND EXISTS (
      SELECT 1 FROM information_schema.columns x WHERE x.table_schema=c.table_schema
      AND x.table_name=c.table_name AND x.column_name='churchId')
    ORDER BY c.table_schema,c.table_name,c.ordinal_position`,
    [modules],
  );
  const grouped = new Map<string, Table>();
  for (const c of columns) {
    assert.equal(c.engine, "InnoDB");
    const key = c.modName + "_" + c.tbl;
    if (!grouped.has(key)) grouped.set(key, { module: c.modName, name: c.tbl, key, physical: c.tbl, columns: [] });
    grouped.get(key)!.columns.push({ name: c.name, kind: c.kind, required: c.required, pk: c.pk });
  }
  const tables = [...grouped.values()];
  for (const mod of modules)
    assert(
      tables.some((t) => t.module === mod),
      "Missing schema " + mod,
    );
  for (const table of tables) {
    if (tables.filter((t) => t.name === table.name).length > 1) table.physical = table.key;
    assert.deepEqual(
      table.columns.filter((c) => c.pk).map((c) => c.name),
      ["id"],
      table.key,
    );
  }
  const [indexes] = await db.query<RowDataPacket[]>(
    `
    SELECT concat(table_schema,'_',table_name) AS tableKey, index_name AS idx, 1-non_unique AS uniqueKey,
      group_concat(column_name ORDER BY seq_in_index) AS cols
    FROM information_schema.statistics WHERE table_schema IN (?) AND index_name!='PRIMARY'
    GROUP BY table_schema,table_name,index_name,non_unique ORDER BY table_schema,table_name,index_name`,
    [modules],
  );
  return {
    tables,
    indexes: indexes
      .filter((i) => grouped.has(i.tableKey))
      .map((i) => ({
        key: i.tableKey,
        idx: i.idx,
        uniqueKey: i.uniqueKey,
        cols: i.cols,
      })),
  };
}

function type(kind: string) {
  if (["bit", "int", "tinyint"].includes(kind)) return "INTEGER";
  if (["float", "double"].includes(kind)) return "REAL";
  if (
    [
      "varchar",
      "char",
      "enum",
      "longtext",
      "text",
      "mediumtext",
      "date",
      "datetime",
      "time",
      "timestamp",
      "decimal",
      "json",
    ].includes(kind)
  )
    return "TEXT";
  throw Error("Unmapped type " + kind);
}
export function canonical(t: Table, row: Record<string, unknown>) {
  return t.columns.map((c) => {
    const value = row[c.name];
    if (value === null) return null;
    if (c.kind === "bit" && Buffer.isBuffer(value)) return value[0];
    if (c.kind === "json" && typeof value === "string") return JSON.stringify(JSON.parse(value)) as string;
    if (
      typeof value === "string" &&
      c.kind === "datetime" &&
      ["sessionDate", "visitDate", "headcountDate"].includes(c.name)
    ) {
      return value.replace(/ 00:00:00$/, "");
    }
    if (typeof value === "string" || typeof value === "number") return value;
    throw Error("Unexpected data type in " + t.key + "." + c.name);
  });
}
export async function fromMysql(db: Connection, layout: Layout, church: string, scratch = false) {
  const data: Snapshot = new Map();
  for (const t of layout.tables) {
    const name = scratch ? ident(t.key) : qualified(t);
    const [rows] = await db.query<RowDataPacket[]>(
      "SELECT * FROM " + name + " WHERE BINARY churchId=? ORDER BY BINARY id",
      [church],
    );
    data.set(
      t.key,
      rows.map((row) => canonical(t, row)),
    );
  }
  return data;
}
export function fromSqlite(db: DatabaseSync, layout: Layout, church: string) {
  assert.equal(db.prepare("SELECT churchId FROM labManifest").get()?.churchId, church);
  assert.equal(db.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
  const data: Snapshot = new Map();
  for (const t of layout.tables) {
    const rows = db.prepare("SELECT * FROM " + ident(t.physical) + " ORDER BY id").all();
    for (const r of rows) assert.equal(r.churchId, church);
    data.set(
      t.key,
      rows.map((row) => canonical(t, row)),
    );
  }
  return data;
}
export function verify(expected: Snapshot, actual: Snapshot) {
  assert.equal(expected.size, actual.size);
  const hash = (rows: Rows) => createHash("sha256").update(JSON.stringify(rows)).digest("hex");
  for (const [key, rows] of expected) {
    const got = actual.get(key)!;
    assert.equal(got.length, rows.length, key + " count");
    assert.equal(hash(got), hash(rows), key + " contents");
  }
}
export function exportFile(path: string, layout: Layout, data: Snapshot, church: string) {
  writeFileSync(path, "", { flag: "wx", mode: 0o600 });
  const db = new DatabaseSync(path);
  try {
    db.exec("BEGIN; CREATE TABLE labManifest (churchId TEXT PRIMARY KEY, layout TEXT NOT NULL) STRICT;");
    db.prepare("INSERT INTO labManifest VALUES(?,?)").run(church, JSON.stringify(layout));
    for (const t of layout.tables) {
      const defs = t.columns.map(
        (c) =>
          ident(c.name) +
          " " +
          type(c.kind) +
          (c.pk ? " PRIMARY KEY" : "") +
          (c.required || c.name === "churchId" ? " NOT NULL" : "") +
          (c.name === "churchId" ? " REFERENCES labManifest(churchId)" : ""),
      );
      db.exec("CREATE TABLE " + ident(t.physical) + " (" + defs.join(",") + ") STRICT");
      const stmt = db.prepare("INSERT INTO " + ident(t.physical) + " VALUES(" + defs.map(() => "?").join(",") + ")");
      for (const row of data.get(t.key)!) stmt.run(...row);
      for (const i of layout.indexes.filter((i) => i.key === t.key)) {
        db.exec(
          "CREATE " +
            (i.uniqueKey ? "UNIQUE " : "") +
            "INDEX " +
            ident(t.key + "_" + i.idx) +
            " ON " +
            ident(t.physical) +
            "(" +
            i.cols.split(",").map(ident).join(",") +
            ")",
        );
      }
    }
    verify(data, fromSqlite(db, layout, church));
    db.exec("COMMIT");
  } finally {
    db.close();
  }
}
