// Match ChurchRepo.loadBySubDomain's SELECT and executeTakeFirst() exactly.
// No ORDER BY or LIMIT. Changing either can change the chosen church.
const assert = require("node:assert/strict");
const { subDomainKey } = require("../../../tools/shared-trial/language.mjs");
const lookup = "select * from `churches` where `subDomain` = ? and `archivedDate` is null";
const byId = (a, b) => (a.id < b.id ? -1 : Number(a.id > b.id));
const keyForReservation = (value) =>
  subDomainKey(value) ||
  String(value ?? "")
    .trim()
    .toLowerCase();

async function plan(churches, sites, width, read) {
  const used = new Set(["www", "api", "admin", "demo", "app", "checkin"]);
  const grouped = new Map();
  for (const church of churches) {
    used.add(keyForReservation(church.value));
    if (!church.active || !church.value) continue;
    const key = subDomainKey(church.value);
    assert(key, "Invalid active church key");
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(church);
  }
  for (const site of sites) used.add(keyForReservation(site.value));
  const groups = [];
  let skipped = 0;
  for (const key of [...grouped.keys()].sort()) {
    const group = grouped.get(key);
    if (group.length < 2) continue;
    assert(group.length < 250 && groups.length < 250);
    const expected = group.map((c) => c.id).sort();
    const hits = [];
    for (let i = 0; i < 3; i++) {
      const rows = await read(key);
      assert.deepEqual(rows.map((r) => r.id).sort(), expected, "SQL and normalized groups differ");
      hits.push(rows[0].id);
    }
    const owner = hits.every((id) => id === hits[0]) ? hits[0] : null;
    const members = [];
    let n = 2;
    for (const c of group.toSorted(byId)) {
      const member = { id: c.id, original: c.value };
      if (owner && owner !== c.id) {
        for (;;) {
          assert(n < 10000);
          const suffix = String(n++);
          const candidate = key.slice(0, Math.min(63, width) - suffix.length) + suffix;
          if (used.has(candidate)) {
            skipped++;
            continue;
          }
          assert(subDomainKey(candidate) === candidate);
          assert.equal((await read(candidate)).length, 0);
          member.next = candidate;
          used.add(candidate);
          break;
        }
      }
      members.push(member);
    }
    groups.push({ key, owner, members });
  }
  return { groups, skipped };
}

async function preview(db, churches, sites) {
  const [[column]] = await db.query(
    "SELECT character_maximum_length AS width FROM information_schema.columns WHERE table_schema=database() AND table_name='churches' AND column_name='subDomain'",
  );
  const width = Number(column.width);
  assert(Number.isInteger(width) && width >= 8);
  const [routes] = await db.query("SELECT churchId AS id,routeKey AS value FROM demoOwnedRoutes WHERE kind='domain'");
  const [activity] =
    await db.query(`SELECT DISTINCT churchId AS id FROM accessLogs WHERE loginTime >= UTC_TIMESTAMP()-INTERVAL 180 DAY
    UNION SELECT DISTINCT churchId FROM userChurches WHERE lastAccessed >= UTC_TIMESTAMP()-INTERVAL 180 DAY`);
  const active = new Set(activity.map((r) => r.id));
  const custom = new Set(routes.map((r) => r.id));
  const reserved = routes
    .filter((r) => r.value.toLowerCase().endsWith(".b1.church"))
    .map((r) => ({ value: r.value.slice(0, -10) }));
  const result = await plan(
    churches,
    [...sites, ...reserved],
    width,
    async (key) => (await db.query(lookup, [key]))[0],
  );
  for (const g of result.groups) {
    for (const member of g.members) {
      member.recent = active.has(member.id);
      member.domain = custom.has(member.id);
    }
  }
  return result;
}
module.exports = { plan, preview, lookup };
