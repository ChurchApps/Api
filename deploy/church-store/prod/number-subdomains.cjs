const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { subDomainKey } = require("../../../tools/shared-trial/language.mjs");
const { lookup } = require("./subdomain-plan.cjs");

// One reviewed snapshot only. No caller-supplied SQL, names, or church IDs.
const approved =
  "b4548bc8e86c37d22030e35ee8f4fc332410fbc473e09dfd6e2ad2436ada6d70";

module.exports = async function apply(db, snapshot, confirmation, step = () => {}) {
  assert.equal(confirmation, approved);
  assert.equal(
    createHash("sha256").update(JSON.stringify(snapshot)).digest("hex"),
    approved,
  );
  const { groups } = snapshot;
  const members = groups.flatMap((g) => g.members);
  const changes = members.filter((m) => m.next);
  const expected = new Map(members.map((m) => [m.id, m.next || m.original]));
  const names = [...expected.values()];
  assert(
    groups.length === 93 &&
      changes.length === 115 &&
      expected.size === 208 &&
      new Set(names).size === 208,
  );
  assert(groups.every((g) => g.owner && expected.get(g.owner) === g.key));
  assert(changes.every((m) => !m.domain && /^[a-z0-9]{1,45}$/.test(m.next)));
  const targets = new Set(changes.map((m) => m.next));
  const changedIds = new Set(changes.map((m) => m.id));
  await db.rollback(); // release the read-only preview
  step("engine");
  const [engines] = await db.query(
    "SELECT ENGINE AS storageEngine FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name IN ('churches','demoOwnedRoutes')",
  );
  assert(engines.length === 2 && engines.every((r) => r.storageEngine === "InnoDB"));
  step("transaction");
  await db.query("SET SESSION innodb_lock_wait_timeout=3");
  await db.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
  await db.beginTransaction();
  try {
    step("reservations");
    const sql =
      "SELECT id, subDomain AS value, archivedDate IS NULL AS active FROM churches WHERE subDomain IN (?) FOR UPDATE";
    const [before] = await db.query(sql, [names]);
    assert(!before.some((r) => targets.has(subDomainKey(r.value))));
    const active = before.filter((r) => r.active);
    assert(
      active.length === members.length &&
        members.every((m) =>
          active.some((r) => r.id === m.id && r.value === m.original),
        ),
    );
    step("site-ownership");
    const [routes] = await db.query(
      "SELECT kind, routeKey, churchId FROM demoOwnedRoutes WHERE kind IN ('site','domain') LOCK IN SHARE MODE",
    );
    for (const r of routes) {
      if (r.kind === "domain") {
        assert(!changedIds.has(r.churchId));
        if (!r.routeKey.toLowerCase().endsWith(".b1.church")) continue;
      }
      assert(
        !targets.has(
          subDomainKey(
            r.kind === "domain" ? r.routeKey.slice(0, -10) : r.routeKey,
          ),
        ),
      );
    }
    step("church-ownership");
    for (const group of groups) {
      const [rows] = await db.query(lookup, [group.key]);
      assert(rows[0]?.id === group.owner);
    }
    step("write");
    const clauses = changes.map(() => "WHEN ? THEN ?").join(" ");
    const [res] = await db.query(
      "UPDATE churches SET subDomain=CASE id " +
        clauses +
        " ELSE subDomain END WHERE id IN (?) AND archivedDate IS NULL",
      [...changes.flatMap((m) => [m.id, m.next]), [...changedIds]],
    );
    assert(res.affectedRows === changes.length && res.warningStatus === 0);
    step("verification");
    const [after] = await db.query(sql, [names]);
    const live = after.filter((r) => r.active);
    assert(
      live.length === expected.size &&
        live.every((r) => expected.get(r.id) === r.value),
    );
    step("commit");
    await db.commit();
    return { applied: changes.length, preserved: groups.length };
  } catch (err) {
    await db.rollback();
    throw err;
  }
};
