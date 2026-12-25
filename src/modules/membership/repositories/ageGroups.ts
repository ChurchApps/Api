import { sql, type RawBuilder } from "kysely";
import { getDb } from "../db/index.js";

interface AgeGenderCountRow {
  ageGroup: string;
  gender: string;
  count: number | string;
}

export async function loadAgeGroups(source: RawBuilder<unknown>) {
  const { rows } = await sql<AgeGenderCountRow>`SELECT
    CASE
      WHEN age BETWEEN 0 AND 3 THEN '0-3'
      WHEN age BETWEEN 4 AND 11 THEN '4-11'
      WHEN age BETWEEN 12 AND 18 THEN '12-18'
      WHEN age BETWEEN 19 AND 25 THEN '19-25'
      WHEN age BETWEEN 26 AND 35 THEN '26-35'
      WHEN age BETWEEN 36 AND 50 THEN '36-50'
      WHEN age BETWEEN 51 AND 64 THEN '51-64'
      ELSE '65+'
    END AS ageGroup,
    COALESCE(NULLIF(TRIM(gender), ''), 'Unassigned') AS gender,
    COUNT(*) AS count
    FROM (
      ${source}
    ) sub
    GROUP BY ageGroup, gender`.execute(getDb());

  const order = [
    "0-3", "4-11", "12-18", "19-25", "26-35", "36-50", "51-64", "65+"
  ];
  const buckets = new Map(order.map((group) => [group, { group, female: 0, male: 0, unassigned: 0 }]));
  for (const row of rows) {
    const bucket = buckets.get(row.ageGroup);
    if (!bucket) continue;
    const gender = String(row.gender).toLowerCase();
    const key = gender === "female" || gender === "male" ? gender : "unassigned";
    bucket[key] += Number(row.count);
  }
  return [...buckets.values()];
}
