import { type Kysely } from "kysely";

export async function up(db: Kysely<any>): Promise<void> {
  await db.schema.createIndex("idx_arrangementKeys_churchId_arrangementId").on("arrangementKeys").columns(["churchId", "arrangementId"]).execute();
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.dropIndex("idx_arrangementKeys_churchId_arrangementId").on("arrangementKeys").execute();
}
