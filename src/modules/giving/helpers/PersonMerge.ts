import { KyselyPool, type DynamicDatabase } from "../../../shared/infrastructure/KyselyPool.js";
import { PersonReferenceMover, type PersonMerge } from "../../../shared/infrastructure/PersonReferenceMover.js";

interface CustomerRow { id: string; personId: string; provider: string | null; metadata: Record<string, unknown> | string | null }

const metadataOf = (row: CustomerRow): Record<string, unknown> => {
  if (typeof row.metadata !== "string") return row.metadata || {};
  try { return JSON.parse(row.metadata) || {}; } catch { return {}; }
};

export async function mergeGivingPerson(merge: PersonMerge) {
  const db = KyselyPool.getDb<DynamicDatabase>("giving");
  const { churchId, winnerId, loserId } = merge;
  const mover = new PersonReferenceMover(db, merge);
  // The gifts staff can see, for the donation.updated events that follow the merge.
  const donations = await db.selectFrom("donations").selectAll().where("churchId", "=", churchId).where("personId", "=", loserId)
    .where((eb) => eb.or([eb("status", "is", null), eb("status", "=", "complete")])).execute() as { id?: string }[];
  await mover.move("donations", "personId");
  await mover.move("donations", "enteredBy");
  await mover.moveUnique("pledges", "personId", ["campaignId"]);

  // Recurring gifts arrive by customer id, so both people's customers must survive. CustomerRepo.save replaces a
  // person's primary customer; marking the second one as an extra keeps it out of that.
  const customers = await db.selectFrom("customers").select(["id", "personId", "provider", "metadata"])
    .where("churchId", "=", churchId).where("personId", "in", [winnerId, loserId]).execute() as unknown as CustomerRow[];
  const providerOf = (c: CustomerRow) => (c.provider || "stripe").toLowerCase();
  const isPrimary = (c: CustomerRow) => !metadataOf(c).guest;
  const winnerProviders = new Set(customers.filter((c) => c.personId === winnerId && isPrimary(c)).map(providerOf));
  for (const customer of customers) {
    if (customer.personId !== loserId || !isPrimary(customer) || !winnerProviders.has(providerOf(customer))) continue;
    await db.updateTable("customers").set({ metadata: JSON.stringify({ ...metadataOf(customer), guest: true }) })
      .where("churchId", "=", churchId).where("id", "=", customer.id).execute();
  }
  await mover.move("customers", "personId");
  await mover.move("subscriptions", "personId");
  return { ...mover.counts(), donations };
}
