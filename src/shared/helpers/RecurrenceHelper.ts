import * as rrulePkg from "rrule";

const rruleModule = rrulePkg as typeof rrulePkg & { default?: typeof rrulePkg };
const RRule = rruleModule.RRule ?? rruleModule.default?.RRule;

export interface RecurringEventSource {
  start: Date | string;
  end: Date | string;
  recurrenceRule?: string;
  exceptionDates?: Array<Date | string>;
}

export interface Occurrence {
  start: Date;
  end: Date;
}

export class RecurrenceHelper {
  public static getOccurrences(event: RecurringEventSource, windowStart: Date, windowEnd: Date, max = 200): Occurrence[] {
    const start = new Date(event.start);
    const end = new Date(event.end);
    const rule = this.parseRule(event.recurrenceRule, start);
    if (!rule || rule.options.freq > RRule.DAILY) {
      return this.overlaps(start, end, windowStart, windowEnd) ? [{ start, end }] : [];
    }

    const duration = Math.max(end.getTime() - start.getTime(), 0);
    const dates = rule.between(this.toFakeUtc(windowStart), this.toFakeUtc(windowEnd), true, (_d, i) => i < max);
    const occurrences = dates.map((d) => {
      const local = this.fromFakeUtc(d);
      local.setHours(start.getHours(), start.getMinutes(), start.getSeconds(), 0);
      return { start: local, end: new Date(local.getTime() + duration) };
    });
    return this.withoutExceptions(occurrences, event.exceptionDates);
  }

  private static parseRule(value: string | undefined, start: Date): rrulePkg.RRule | null {
    if (!value) return null;
    try {
      return new RRule({ ...RRule.parseString(value), dtstart: this.toFakeUtc(start) });
    } catch {
      return null;
    }
  }

  private static calendarDateKey(d: Date | string) {
    const dt = d instanceof Date ? d : new Date(d);
    if (isNaN(dt.getTime())) return "";
    return `${dt.getFullYear()}-${dt.getMonth()}-${dt.getDate()}`;
  }

  private static withoutExceptions(occurrences: Occurrence[], exceptionDates?: Array<Date | string>) {
    if (!exceptionDates?.length) return occurrences;
    const excluded = new Set(exceptionDates.map(this.calendarDateKey));
    return occurrences.filter((o) => !excluded.has(this.calendarDateKey(o.start)));
  }

  private static toFakeUtc(d: Date): Date {
    return new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds()));
  }

  private static fromFakeUtc(d: Date): Date {
    return new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds());
  }

  public static overlaps(aStart: Date, aEnd: Date, bStart: Date, bEnd: Date): boolean {
    return aStart < bEnd && bStart < aEnd;
  }
}
