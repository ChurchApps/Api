import type { Person } from "../models/index.js";

const ROLE_ORDER: Record<string, number> = { Head: 0, Spouse: 1, Child: 2 };
const roleRank = (p: Person) => ROLE_ORDER[p.householdRole || ""] ?? 3;

const birthTime = (value?: Date | string) => {
  const time = value ? new Date(value).getTime() : NaN;
  return Number.isNaN(time) ? Number.POSITIVE_INFINITY : time;
};

export class HouseholdOrderHelper {
  // Numbers each household's members Head, Spouse, Child, everyone else; then oldest first; then by name (the printed
  // directory's order). Clients sort by the number, so birth dates (read from sources) need not be sent.
  public static stamp<T extends Person>(models: T[], sources: { id?: string; birthDate?: Date | string }[] = models): T[] {
    const births = new Map(sources.map((s) => [s.id, birthTime(s.birthDate)]));
    const born = (p: Person) => births.get(p.id) ?? Number.POSITIVE_INFINITY;

    const households = new Map<string, T[]>();
    models.forEach((m) => {
      if (!m.householdId) return;
      const members = households.get(m.householdId);
      if (members) members.push(m);
      else households.set(m.householdId, [m]);
    });

    households.forEach((members) => {
      members.sort((a, b) => {
        if (roleRank(a) !== roleRank(b)) return roleRank(a) - roleRank(b);
        if (born(a) !== born(b)) return born(a) < born(b) ? -1 : 1;
        return (a.name?.display || "").localeCompare(b.name?.display || "");
      });
      members.forEach((m, index) => { m.householdOrder = index; });
    });
    return models;
  }
}
