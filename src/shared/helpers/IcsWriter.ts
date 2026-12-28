import { randomUUID } from "crypto";

// A [year, month, day] array is an all-day date; a number is a moment in epoch milliseconds.
export type IcsDate = number | [number, number, number];

export interface IcsEvent {
  uid?: string;
  start: IcsDate;
  end?: IcsDate;
  title?: string;
  description?: string;
  location?: string;
  recurrenceRule?: string;
  exclusionDates?: number[];
}

export interface IcsResult {
  error: Error | null;
  value: string | null;
}

// Writes iCalendar (RFC 5545) files.
export class IcsWriter {
  static createEvents(events: IcsEvent[], options: { calName?: string } = {}): IcsResult {
    try {
      const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "CALSCALE:GREGORIAN", "PRODID:-//ChurchApps//Api//EN", "METHOD:PUBLISH"];
      if (options.calName) lines.push("X-WR-CALNAME:" + this.newLines(options.calName));
      lines.push("X-PUBLISHED-TTL:PT1H");
      for (const event of events) lines.push(...this.eventLines(event));
      lines.push("END:VCALENDAR");
      return { error: null, value: lines.map((line) => this.fold(line) + "\r\n").join("") };
    } catch (error) {
      return { error: error as Error, value: null };
    }
  }

  private static eventLines(event: IcsEvent): string[] {
    const lines = ["BEGIN:VEVENT", "UID:" + this.newLines(event.uid || randomUUID())];
    if (event.title) lines.push("SUMMARY:" + this.text(event.title));
    lines.push("DTSTAMP:" + this.date(Date.now()), this.dateLine("DTSTART", event.start));
    // A single all-day event needs no end.
    const sameDay = Array.isArray(event.start) && Array.isArray(event.end) && event.start.join() === event.end.join();
    if (event.end !== undefined && !sameDay) lines.push(this.dateLine("DTEND", event.end));
    if (event.description) lines.push("DESCRIPTION:" + this.text(event.description));
    if (event.location) lines.push("LOCATION:" + this.text(event.location));
    if (event.recurrenceRule) lines.push("RRULE:" + this.newLines(event.recurrenceRule));
    if (event.exclusionDates?.length) lines.push("EXDATE:" + event.exclusionDates.map((d) => this.date(d)).join(","));
    lines.push("END:VEVENT");
    return lines;
  }

  private static dateLine(name: string, value: IcsDate): string {
    return `${name}${Array.isArray(value) ? ";VALUE=DATE" : ""}:${this.date(value)}`;
  }

  private static date(value: IcsDate): string {
    if (Array.isArray(value)) return value.map((part) => String(part).padStart(2, "0")).join("");
    // toISOString throws on an invalid date, which createEvents reports as an error.
    return new Date(value).toISOString().replace(/\.\d+/, "").replace(/[-:]/g, "");
  }

  private static newLines(value: string): string {
    return value.replace(/\r?\n/g, "\\n");
  }

  private static text(value: string): string {
    return this.newLines(value.replace(/\\/g, "\\\\")).replace(/;/g, "\\;").replace(/,/g, "\\,");
  }

  // Long lines continue on the next one after a tab. Splitting by code point keeps emoji whole.
  private static fold(line: string): string {
    const characters = Array.from(line);
    if (characters.length <= 75) return line;
    const parts = [characters.slice(0, 75).join("")];
    for (let i = 75; i < characters.length; i += 74) parts.push(characters.slice(i, i + 74).join(""));
    return parts.join("\r\n\t");
  }
}
