import { sql } from "kysely";
import { getDb } from "../db/index.js";

export async function acceptedVolunteers(churchId: string, previous: string, start: string, until: string) {
  const result = await sql<{ personId: string; ministryId: string; currentPeriod: number }>`
    SELECT DISTINCT a.personId, l.ministryId, CASE WHEN l.serviceDate >= ${start} THEN 1 ELSE 0 END AS currentPeriod FROM assignments a
    JOIN positions p ON p.id=a.positionId AND a.churchId=p.churchId
    JOIN plans l ON l.id=p.planId AND p.churchId=l.churchId
    WHERE a.churchId=${churchId} AND a.status='Accepted'
      AND l.serviceDate >= ${previous} AND l.serviceDate < ${until}`.execute(getDb());
  return result.rows;
}
