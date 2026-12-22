import { CurrencyDefaults } from "./CurrencyDefaults.js";
import { DateHelper } from "./DateHelper.js";

const DEFAULT_ZONE = "America/New_York";
const AMERICAS_CURRENCIES = ["usd", "cad", "mxn", "brl"];

export class ChurchDateHelper {
  // The calendar day ("YYYY-MM-DD") a moment falls on for the church: its own zone, then its first campus's zone, then New York (DateHelper's default).
  static async toChurchDate(churchId: string, date: Date): Promise<string> {
    try {
      return DateHelper.toChurchTime(date, await this.loadTimeZone(churchId)).slice(0, 10);
    } catch (e) {
      // A bad or unreadable zone must never lose the gift.
      console.error(`Could not use the time zone of church ${churchId}; using the default.`, e);
      return DateHelper.toChurchTime(date).slice(0, 10);
    }
  }

  private static async loadTimeZone(churchId: string): Promise<string | undefined> {
    // Imported on use: the module gateways load every module's repos.
    const { getMembershipModuleGateway } = await import("../modules/index.js");
    const gateway = getMembershipModuleGateway();
    const church = await gateway.loadChurch(churchId);
    const zone = church?.timeZone || (await gateway.loadCampusTimeZone(churchId)) || undefined;
    // Many churches had New York filled in for them. Overseas it dates a morning gift the day before, so those stay on the UTC day.
    const currency = CurrencyDefaults.currencyForCountry(church?.country);
    const overseas = !!currency && !AMERICAS_CURRENCIES.includes(currency);
    return overseas && (!zone || zone === DEFAULT_ZONE) ? "UTC" : zone;
  }
}
