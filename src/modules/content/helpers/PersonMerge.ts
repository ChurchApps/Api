import { KyselyPool, type DynamicDatabase } from "../../../shared/infrastructure/KyselyPool.js";
import { PersonReferenceMover, type PersonMerge } from "../../../shared/infrastructure/PersonReferenceMover.js";

export async function mergeContentPerson(merge: PersonMerge, households?: { winner: string; loser: string }) {
  const db = KyselyPool.getDb<DynamicDatabase>("content");
  const mover = new PersonReferenceMover(db, merge);
  await mover.moveUnique("eventRsvps", "personId", ["eventId", "occurrenceStart"]);
  // Two registrations for one event are kept: each has its own payments, form answers and places.
  await mover.move("registrations", "personId");
  await mover.move("registrationMembers", "personId");
  await mover.move("registrationPayments", "personId");
  if (households) {
    await db.updateTable("registrations").set({ householdId: households.winner })
      .where("churchId", "=", merge.churchId).where("householdId", "=", households.loser).execute();
  }
  await mover.move("events", "requestedBy");
  await mover.move("events", "resolvedBy");
  await mover.move("eventBookings", "requestedBy");
  await mover.move("eventBookings", "resolvedBy");
  await mover.move("posts", "authorId");
  // Stored bytes are found by externalId, so they do not move.
  await mover.move("files", "contentId", { contentType: "person" });
  await mover.move("links", "linkData", { category: "personLink" });
  return mover.counts();
}
