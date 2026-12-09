export class PlanCopyDateHelper {
  /** Moves a copied time by the number of calendar days between the source plan's date and the target plan's date. */
  static shiftTime(time: Date, serviceDate: Date, oldServiceDate: Date) {
    // Count calendar days between the two dates as PlanRepo stores them (the UTC date part). The old date comes back
    // from the DATE column as midnight UTC while the new one is the browser's local noon, so a raw millisecond diff
    // is off by a fraction of a day and rounds up a whole day west of Greenwich.
    const day = (d: Date) => Date.parse(new Date(d).toISOString().slice(0, 10));
    const dayDiff = Math.round((day(serviceDate) - day(oldServiceDate)) / 86400000);
    const result = new Date(time);
    result.setUTCDate(result.getUTCDate() + dayDiff);
    return result;
  }
}
