import assert from "node:assert/strict";
import type { Layout, Snapshot } from "./bundle.js";

// Some demo imports may contain old orphan records. Distinguish those from new losses.
const links = [
  ["attendance_visitSessions", "visitId", "attendance_visits"],
  ["attendance_visitSessions", "sessionId", "attendance_sessions"],
  ["attendance_visits", "personId", "membership_people"],
  ["attendance_sessions", "groupId", "membership_groups"],
  ["membership_groupMembers", "personId", "membership_people"],
  ["membership_groupMembers", "groupId", "membership_groups"],
  ["giving_fundDonations", "donationId", "giving_donations"],
  ["giving_fundDonations", "fundId", "giving_funds"],
  ["giving_donations", "personId", "membership_people"],
  ["messaging_messages", "conversationId", "messaging_conversations"],
  ["doing_planItems", "planId", "doing_plans"],
];
export function inspect(layout: Layout, data: Snapshot) {
  function values(key: string, column: string) {
    const i = layout.tables.find((t) => t.key === key)!.columns.findIndex((c) => c.name === column);
    assert(i >= 0, key + " missing " + column);
    return data.get(key)!.map((r) => r[i]);
  }
  const missing = new Set<string>();
  for (const [source, column, target] of links) {
    const ids = new Set(values(target, "id"));
    const rows = values(source, "id");
    values(source, column).forEach((value, i) => {
      if (value && !ids.has(value)) missing.add(source + "." + column + ":" + rows[i]);
    });
  }
  // Preserve the original floating-point values in the row checks. Also compare
  // aggregates in cents for this demo fixture, without adding floating-point money.
  const totals: Record<string, bigint> = {};
  const currency = values("giving_donations", "currency");
  const byId = new Map(values("giving_donations", "id").map((id, i) => [id, currency[i]]));
  const allocations = values("giving_fundDonations", "donationId");
  for (const table of ["giving_donations", "giving_fundDonations"]) {
    values(table, "amount").forEach((v, i) => {
      if (v === null) return;
      const cents = Math.round(Number(v) * 100);
      assert(
        Number.isSafeInteger(cents) && Math.abs(Number(v) * 100 - cents) < 1e-6,
        "Demo totals require cent precision",
      );
      const key = table + ":" + (table === "giving_donations" ? currency[i] : byId.get(allocations[i]));
      totals[key] = (totals[key] ?? 0n) + BigInt(cents);
    });
  }
  return { missing, totals };
}
export function compareChecks(original: ReturnType<typeof inspect>, next: ReturnType<typeof inspect>) {
  assert.deepEqual(next.totals, original.totals);
  assert.equal([...next.missing].filter((k) => !original.missing.has(k)).length, 0, "New unresolved relationships");
}
