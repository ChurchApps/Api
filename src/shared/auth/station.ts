export const stationModes = ["self", "manned", "checkout"] as const;
export type StationMode = typeof stationModes[number];

export function stationMode(scopes?: string): StationMode | undefined {
  return stationModes.find(mode => scopes === "station:" + mode);
}

// A station never inherits the enrolling user's roles. Accept only the exact kiosk routes.
export function stationAccess(mode: StationMode, method: string, path: string) {
  const route = path.toLowerCase().replace(/\/$/, "");
  if (method === "GET") {
    if (/^\/membership\/(apikeys\/station|campuses|groups|people\/(search|search\/phone|ids|household\/[a-z0-9_-]+))$/.test(route)) return true;
    if (/^\/attendance\/(services|servicetimes|groupservicetimes|labeltemplates|checkin\/settings|visits\/(availability|code\/[a-z0-9]{4}))$/.test(route)) return true;
    if (route === "/attendance/visits/checkin") return mode !== "checkout";
    return mode !== "self" && /^\/(attendance\/visits\/active|membership\/householdpickup\/[a-z0-9_-]+)$/.test(route);
  }
  if (method !== "POST") return false;
  if (route === "/attendance/visits/checkout") return mode !== "self";
  return mode !== "checkout" && ["/attendance/visits/checkin", "/membership/people/stationguest"].includes(route);
}
