import { DateHelper } from "../../../shared/helpers/DateHelper.js";

const HOUR_MS = 60 * 60 * 1000;
// A child still in a room this long after check-in can be picked up even though the date has changed.
const OPEN_VISIT_HOURS = 12;

interface DatedVisit {
  serviceId?: string;
  visitDate?: Date | string;
  checkinTime?: Date | string;
}

// What "today" means for check-in: the calendar date where the service meets, never the server's date.
export class CheckinDays {
  constructor(private readonly zoneFor: (serviceId?: string | null) => string | undefined, private readonly now = new Date()) {}

  // Church-local date, "YYYY-MM-DD". Without a service this is the church's own zone.
  today(serviceId?: string | null): string {
    return this.localDate(this.now, serviceId);
  }

  // The same date as server-local midnight, which is how visitDate/sessionDate are read from the database
  // and what DateHelper.toMysqlDateOnly turns back into the same calendar date in any server zone.
  todayDate(serviceId?: string | null): Date {
    return DateHelper.fromDateOnly(this.today(serviceId));
  }

  // The instant a stored calendar date began at the church.
  dayStart(date: Date | string, serviceId?: string | null): Date {
    const day = DateHelper.toMysqlDateOnly(date);
    try {
      return DateHelper.churchDayStart(day, this.zoneFor(serviceId));
    } catch {
      return DateHelper.churchDayStart(day);
    }
  }

  // Stored dates that isCurrent can accept, whatever zone each service is in: from <= date < until.
  get range() {
    const utcDay = (days: number) => new Date(this.now.getTime() + days * 24 * HOUR_MS).toISOString().substring(0, 10);
    return { from: utcDay(-2), until: utcDay(2) };
  }

  // Whether an open visit belongs to what is going on now: dated today for its own service, or checked in
  // within the last hours on a date that has since changed.
  isCurrent(visit: DatedVisit): boolean {
    const day = DateHelper.toMysqlDateOnly(visit.visitDate);
    if (day === this.today(visit.serviceId)) return true;
    if (!visit.checkinTime) return false;
    const checkin = new Date(visit.checkinTime);
    const age = this.now.getTime() - checkin.getTime();
    if (!(age >= 0 && age < OPEN_VISIT_HOURS * HOUR_MS)) return false;
    // The date must be the one the check-in happened on, so attendance logged now for another day stays out.
    // Rows saved before check-in used the church's date carry the UTC one.
    return day === this.localDate(checkin, visit.serviceId) || day === checkin.toISOString().substring(0, 10);
  }

  private localDate(at: Date, serviceId?: string | null): string {
    try {
      return DateHelper.toChurchTime(at, this.zoneFor(serviceId)).substring(0, 10);
    } catch {
      // Stored zones are free text; a bad one must not stop check-in.
      return DateHelper.toChurchTime(at).substring(0, 10);
    }
  }
}
