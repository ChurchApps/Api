import { getMembershipModuleGateway } from "../../../shared/modules/index.js";
import { CurrencyDefaults } from "../../../shared/helpers/CurrencyDefaults.js";
import { CheckinDays } from "./CheckinDays.js";

interface ServiceLoader {
  loadAll(churchId: string): Promise<{ id: string; campusId?: string | null }[]>;
}

const DEFAULT_ZONE = "America/New_York";
const AMERICAS_CURRENCIES = ["usd", "cad", "mxn", "brl"];

export class CheckinTimeZoneHelper {
  // Returns the zone each service time's check-in window is measured in: its service's campus zone,
  // then the church zone, then the first campus zone. Undefined means New York (DateHelper default).
  // The campus comes first because most churches had America/New_York backfilled as their church zone.
  static async load(churchId: string, serviceRepo: ServiceLoader): Promise<(serviceTime: { serviceId?: string | null }) => string | undefined> {
    const { campusZoneFor, fallback } = await this.loadZones(churchId, serviceRepo);
    return (serviceTime) => campusZoneFor(serviceTime.serviceId) || fallback;
  }

  // Resolves check-in's "today" per service, in the same zones as load().
  static async loadDays(churchId: string, serviceRepo: ServiceLoader): Promise<CheckinDays> {
    const { church, campusZoneFor, fallback } = await this.loadZones(churchId, serviceRepo);
    // A church overseas that never set a zone would have Sunday morning dated Saturday by the New York
    // default, so it stays on the UTC date.
    const unset = !fallback || fallback === DEFAULT_ZONE;
    const dayFallback = unset && this.isOutsideAmericas(church?.country) ? "UTC" : fallback;
    return new CheckinDays((serviceId) => campusZoneFor(serviceId) || dayFallback);
  }

  private static async loadZones(churchId: string, serviceRepo: ServiceLoader) {
    const gateway = getMembershipModuleGateway();
    const [church, campusZones, services] = await Promise.all([gateway.loadChurch(churchId), gateway.loadCampusTimeZones(churchId), serviceRepo.loadAll(churchId)]);
    const serviceCampus: Record<string, string> = {};
    services.forEach((s) => { if (s.campusId) serviceCampus[s.id] = s.campusId; });
    const fallback = church?.timeZone || (await gateway.loadCampusTimeZone(churchId)) || undefined;
    return { church, fallback, campusZoneFor: (serviceId?: string | null): string | undefined => campusZones[serviceCampus[serviceId ?? ""]] };
  }

  // Only for a country we recognize; country is free text and often blank.
  private static isOutsideAmericas(country?: string) {
    const currency = CurrencyDefaults.currencyForCountry(country);
    return !!currency && !AMERICAS_CURRENCIES.includes(currency);
  }
}
