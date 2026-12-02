import { type Kysely, sql } from "kysely";

// MySQL commits each DDL statement, so a run that added the column but never reached
// kysely_migration must not fail on "Duplicate column" when it is retried.
async function columnExists(db: Kysely<any>, table: string, column: string): Promise<boolean> {
  const result = await sql<{ count: number }>`
    SELECT COUNT(*) as count
    FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ${table} AND COLUMN_NAME = ${column}
  `.execute(db);
  return Number((result.rows[0] as any)?.count ?? 0) > 0;
}

async function addColumnIfMissing(db: Kysely<any>, table: string, column: string, definition: string) {
  if (await columnExists(db, table, column)) return;
  await sql.raw(`ALTER TABLE ${table} ADD COLUMN ${definition}`).execute(db);
}

// An optional category lets a church narrow its Songs list, e.g. to Sunday songs (#1730).
export async function up(db: Kysely<any>): Promise<void> {
  await addColumnIfMissing(db, "songs", "categoryName", "categoryName VARCHAR(50) NULL");
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE songs DROP COLUMN categoryName`.execute(db);
}
