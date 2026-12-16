// The pilot reuses MySQL-compiled repository queries. Keep parameter slots intact,
// including bound interval lengths. This function is only called for SQLite.
export function sqliteSql(sql: string) {
  return sql
    .replace(/\bDATE_(ADD|SUB)\(\s*(CURDATE\(\)|NOW\(\)|[\w.]+|\?)\s*,\s*INTERVAL\s+(\?|-?\d+)\s+(DAY|MONTH|HOUR|MINUTE|SECOND)\s*\)/gi,
      (_, operation: string, value: string, count: string, unit: string) => {
        const fn = value.toUpperCase() === "CURDATE()" ? "date" : "datetime";
        const amount = operation.toUpperCase() === "SUB" ? `(-1 * ${count})` : count;
        return `${fn}(${value}, ${amount} || ' ${unit.toLowerCase()}')`;
      })
    .replace(/\bCURDATE\(\)\s*([+-])\s*INTERVAL\s+(\d+)\s+DAY\b/gi, "date(CURDATE(), '$1$2 days')")
    .replace(/\bTIMESTAMPDIFF\(YEAR,\s*([\w.]+),\s*CURDATE\(\)\)/gi,
      "(year(CURDATE()) - year($1) - (strftime('%m%d', CURDATE()) < strftime('%m%d', $1)))")
    // MySQL day-of-week numbers Sunday as 1. substr keeps strftime working on stored datetimes.
    .replace(/\bDAYOFMONTH\(([\w.]+)\)/gi, "cast(day($1) as integer)")
    .replace(/\bDAYOFWEEK\(([\w.]+)\)/gi, "(cast(strftime('%w', substr($1, 1, 10)) as integer) + 1)")
    .replace(/\bNOW\(3\)/gi, "strftime('%Y-%m-%d %H:%M:%f','now')")
    .replace(/\bFROM\s+dual\s+WHERE\b/gi, "WHERE")
    .replace(/\binsert ignore into\b/gi, "insert or ignore into")
    .replace(/\bon duplicate key update\b/gi, "on conflict do update set")
    .replace(/\bvalues\((`?[a-zA-Z_]\w*`?)\)/gi, "excluded.$1");
}

// Only report templates use these fixed expressions. Keep the Sunday as the
// grouping key so the week spanning New Year is not split into two groups.
export function sqliteReport(sql: string) {
  return sql
    .replace(/STR_TO_DATE\(concat\(year\(([\w.]+)\), ' ', week\(\1, 0\), ' Sunday'\), '%X %V %W'\)/gi,
      "date($1, '-6 days', 'weekday 0')")
    .replace(/year\(([\w.]+)\), week\(\1, 0\)/gi, "date($1, '-6 days', 'weekday 0')")
    .replaceAll("MAKEDATE(YEAR(d.donationDate), 1) + INTERVAL (QUARTER(d.donationDate) - 1) * 3 MONTH",
      "date(d.donationDate, 'start of month', '-' || ((month(d.donationDate) - 1) % 3) || ' months')")
    .replaceAll("DATE_ADD(:endDate, INTERVAL 1 DAY)", "date(:endDate, '+1 day')")
    .replace(/month\(([\w.]+)\) = :month/gi, "month($1) = cast(:month as integer)")
    .replace(/DAYOFMONTH\(([\w.]+)\)/gi, "cast(day($1) as integer)")
    .replace("GROUP_CONCAT(DISTINCT DATE_FORMAT(v.visitDate, '%c/%e') ORDER BY DATE_FORMAT(v.visitDate, '%Y-%m-%d') SEPARATOR ', ')",
      "replace(group_concat(distinct printf('%d/%d', month(v.visitDate), day(v.visitDate)) order by date(v.visitDate)), ',', ', ')");
}

// SQLite has no declared type for calculated columns. Match the JSON produced
// by mysql2 for dates and SUM(integer). DATE_FORMAT returns a string on both.
export function sqliteReportTypes(template: string, rows: Record<string, unknown>[]) {
  const weekDate = /\b(?:STR_TO_DATE|MAKEDATE)\(/i.test(template);
  for (const row of rows) {
    if (weekDate && typeof row.week === "string") row.week = new Date(row.week + "T00:00:00");
    if (typeof row.lastGiftDate === "string") row.lastGiftDate = new Date(row.lastGiftDate.length === 10 ? row.lastGiftDate + "T00:00:00" : row.lastGiftDate.replace(" ", "T"));
    if (typeof row.headcount === "number") row.headcount = String(row.headcount);
    if (typeof row.sessionDate === "string" && /\bdate\(sessionDate\)/i.test(template)) row.sessionDate = new Date(row.sessionDate + "T00:00:00");
  }
}
