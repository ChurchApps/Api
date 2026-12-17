import { sql } from "kysely";
import { getDb } from "../db/index.js";

export async function participation(churchId: string, previous: string, start: string, until: string) {
  // A second service on the same date is not a return visit. Count each person once per day.
  const visits = await sql<{ personId: string; day: string | null; firstDay: string }>`
    SELECT DISTINCT f.personId, date(v.visitDate) AS day, f.firstDay
    FROM (
      SELECT personId, date(min(visitDate)) AS firstDay FROM visits
      WHERE churchId=${churchId} AND visitDate < ${until} GROUP BY personId
    ) f LEFT JOIN visits v ON f.personId=v.personId
      AND v.churchId=${churchId} AND v.visitDate >= ${previous} AND v.visitDate < ${until}
    ORDER BY day`.execute(getDb());
  const rooms = await sql<{ groupId: string; currentCount: number; priorCount: number; peak: number }>`
    SELECT groupId, count(DISTINCT CASE WHEN day >= ${start} THEN personId END) AS currentCount,
      count(DISTINCT CASE WHEN day < ${start} THEN personId END) AS priorCount,
      max(CASE WHEN day >= ${start} THEN size ELSE 0 END) AS peak
    FROM (
      SELECT groupId, day, personId, count(*) OVER (PARTITION BY sessionId) AS size
      FROM (
        SELECT DISTINCT s.id AS sessionId, s.groupId, date(s.sessionDate) AS day, v.personId
        FROM sessions s JOIN visitSessions vs ON vs.sessionId=s.id AND vs.churchId=s.churchId
        JOIN visits v ON v.id=vs.visitId AND v.churchId=s.churchId
        WHERE s.churchId=${churchId} AND s.sessionDate >= ${previous} AND s.sessionDate < ${until}
          AND v.personId IS NOT NULL
      ) occupants
    ) room GROUP BY groupId`.execute(getDb());
  return { visits: visits.rows, rooms: rooms.rows };
}
