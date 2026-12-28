import { Church } from "../models/index.js";
import { Repos } from "../repositories/index.js";
import { RepoManager } from "../../../shared/infrastructure/index.js";

interface NominatimPlace {
  lat?: string;
  lon?: string;
  address?: { house_number?: string; road?: string; cycleway?: string; city?: string; town?: string; village?: string; hamlet?: string; state?: string; postcode?: string; country?: string };
}

export class GeoHelper {
  static async updateChurchAddress(church: Church) {
    const place = await this.geocode(church.address1 + " " + church.address2 + " " + church.city + ", " + church.state + " " + church.zip + " " + church.country);
    if (place) {
      const address = place.address || {};
      if (address.house_number) {
        church.address1 = (address.house_number + " " + (address.road || address.cycleway || "")).trim();
        church.city = address.city || address.town || address.village || address.hamlet;
        church.state = address.state;
        church.country = address.country;
        church.zip = address.postcode;
      }
      church.latitude = place.lat ? parseFloat(place.lat) : undefined;
      church.longitude = place.lon ? parseFloat(place.lon) : undefined;
      (await RepoManager.getRepos<Repos>("membership")).church.save(church);
    }
  }

  // OpenStreetMap's public search: https://nominatim.org/release-docs/latest/api/Search/
  private static async geocode(query: string): Promise<NominatimPlace | undefined> {
    const params = new URLSearchParams({ addressdetails: "1", q: query, format: "json" });
    const response = await fetch(`https://nominatim.openstreetmap.org/search?${params}`, { headers: { Accept: "application/json", "User-Agent": "ChurchApps-Api/1.0" } });
    if (!response.ok) throw new Error(`Address lookup failed: ${response.status}`);
    return (await response.json() as NominatimPlace[])[0];
  }
}
