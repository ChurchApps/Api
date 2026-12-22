import { sql, type RawBuilder, type SqlBool } from "kysely";
import { DateHelper } from "./DateHelper.js";

type Day = Date | string;

/**
 * Compares calendar-date columns (donationDate, visitDate, serviceDate...) by day.
 * SQLite compares them as text, and a day is stored as "2026-01-01" or, on rows that came from MySQL,
 * "2026-01-01 00:00:00". A half-open range on date-only bounds matches both and can still use an index.
 * Not for real timestamps: the time of day in a bound is ignored.
 */
export class CalendarDateSql {
  /** On or after this day. */
  static from(column: string, day: Day): RawBuilder<SqlBool> {
    return sql<SqlBool>`${sql.ref(column)} >= ${DateHelper.toMysqlDateOnly(day)}`;
  }

  /** On or before this day, the whole day included. */
  static through(column: string, day: Day): RawBuilder<SqlBool> {
    return sql<SqlBool>`${sql.ref(column)} < date(${DateHelper.toMysqlDateOnly(day)}, '+1 day')`;
  }

  /** From the first day through the last day, both included. */
  static between(column: string, firstDay: Day, lastDay: Day): RawBuilder<SqlBool> {
    return sql<SqlBool>`(${this.from(column, firstDay)} AND ${this.through(column, lastDay)})`;
  }

  static on(column: string, day: Day): RawBuilder<SqlBool> {
    return this.between(column, day, day);
  }

  /** Both columns hold the same day. Put the column whose index should be used first. */
  static sameDay(column: string, other: string): RawBuilder<SqlBool> {
    const day = sql.ref(other);
    return sql<SqlBool>`(${sql.ref(column)} >= date(${day}) AND ${sql.ref(column)} < date(${day}, '+1 day'))`;
  }
}
