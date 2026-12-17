const dayMs = 86400000;
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export function engagementDates(start: unknown, end: unknown) {
  const valid = (x: unknown): x is string =>
    typeof x === "string" &&
    /^\d{4}-\d\d-\d\d$/.test(x) &&
    Number.isFinite(Date.parse(x)) &&
    iso(Date.parse(x)) === x &&
    x >= "1900-01-01" &&
    x < "9999-12-31";
  if (!valid(start) || !valid(end)) return null;
  const days = (Date.parse(end) - Date.parse(start)) / dayMs + 1;
  if (days < 1 || days > 366) return null;
  return { start, end, previous: iso(Date.parse(start) - days * dayMs), until: iso(Date.parse(end) + dayMs) };
}

type Directory = { people: { id?: string; displayName?: string; householdId?: string }[]; groups: { id?: string; name?: string; capacity?: number }[] };
type Activity = {
  visits: { personId: string; day: string | null; firstDay: string }[];
  rooms: { groupId: string; currentCount: number; priorCount: number; peak: number }[];
};

export function summarizeEngagement(
  dates: NonNullable<ReturnType<typeof engagementDates>>,
  directory: Directory,
  activity: Activity,
  volunteers: { personId: string; ministryId: string; currentPeriod: number }[] | null
) {
  const members = new Map(directory.people.map((p) => [p.id, p]));
  const byPerson = new Map<string, { first: string; last: string; days: number; prior: number }>();
  const weekly = new Map<string, Set<string>>();
  for (let t = Date.parse(dates.start); t < Date.parse(dates.until); t += 7 * dayMs) weekly.set(iso(t), new Set());
  const homes = new Map<string, { first: string; days: Set<string> }>();
  for (const { personId, day, firstDay } of activity.visits) {
    const member = members.get(personId);
    if (!member) continue;
    if (member.householdId) {
      const home = homes.get(member.householdId) ?? { first: firstDay, days: new Set<string>() };
      if (firstDay < home.first) home.first = firstDay;
      if (day) home.days.add(day);
      homes.set(member.householdId, home);
    }
    if (!day) continue;
    const person = byPerson.get(personId) ?? { first: firstDay, last: day, days: 0, prior: 0 };
    if (day > person.last) person.last = day;
    byPerson.set(personId, person);
    if (day < dates.start) person.prior++;
    else {
      person.days++;
      const offset = Math.floor((Date.parse(day) - Date.parse(dates.start)) / (7 * dayMs));
      weekly.get(iso(Date.parse(dates.start) + offset * 7 * dayMs))?.add(personId);
    }
  }
  const visibleGroups = new Map(directory.groups.map((group) => [group.id, group]));
  const serving = new Set<string>();
  const ministryCounts = new Map<string, { current: Set<string>; previous: Set<string> }>();
  for (const { personId, ministryId, currentPeriod } of volunteers || []) {
    if (!members.has(personId)) continue;
    if (currentPeriod) serving.add(personId);
    if (!visibleGroups.has(ministryId)) continue;
    const counts = ministryCounts.get(ministryId) ?? { current: new Set<string>(), previous: new Set<string>() };
    (currentPeriod ? counts.current : counts.previous).add(personId);
    ministryCounts.set(ministryId, counts);
  }
  const ministries = Array.from(ministryCounts, ([id, counts]) => ({
    id,
    name: visibleGroups.get(id)?.name,
    current: counts.current.size,
    previous: counts.previous.size
  }));
  for (const id of serving) if (members.has(id) && !byPerson.has(id)) byPerson.set(id, { first: "", last: "", days: 0, prior: 0 });
  const people = Array.from(byPerson, ([id, row]) => ({
    id,
    name: members.get(id)?.displayName || "Unnamed",
    ...row,
    newcomer: row.first >= dates.start,
    volunteer: volunteers === null ? null : serving.has(id)
  }));
  const groups = activity.rooms.flatMap((row) => {
    const group = visibleGroups.get(row.groupId);
    return group ? [{ ...row, name: group.name, capacity: group.capacity }] : [];
  });
  const newHomes = Array.from(homes.values()).filter((h) => h.first >= dates.start);
  return {
    dates,
    people,
    groups,
    ministries,
    hasServing: volunteers !== null,
    households: { first: newHomes.length, returned: newHomes.filter((h) => h.days.size > 1).length },
    weeks: Array.from(weekly, ([start, ids]) => ({ start, count: ids.size }))
  };
}
