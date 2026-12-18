import { getDb } from "../db/index.js";

export async function engagementDirectory(churchId: string) {
  const db = getDb();
  const people = await db.selectFrom("people").select(["id", "displayName", "householdId"]).where("churchId", "=", churchId).where("removed", "=", false).execute();
  const groups = await db
    .selectFrom("groups")
    .select(["id", "name", "capacity"])
    .where("churchId", "=", churchId)
    .where("removed", "=", false)
    .where((eb) => eb.or([eb("confidential", "=", false), eb("confidential", "is", null)]))
    .execute();
  return { people, groups };
}
