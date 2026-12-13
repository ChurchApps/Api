import type { Kysely } from "kysely";
import { KyselyPool } from "../../../shared/infrastructure/KyselyPool.js";
import type { AttendanceDatabase } from "./DatabaseTypes.js";
import { currentAttendanceDb } from "./context.js";

export function getDb(): Kysely<AttendanceDatabase> {
  const current = currentAttendanceDb();
  if (current) return current;
  return KyselyPool.getDb<AttendanceDatabase>("attendance");
}
