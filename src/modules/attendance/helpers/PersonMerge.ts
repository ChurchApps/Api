import { KyselyPool, type DynamicDatabase } from "../../../shared/infrastructure/KyselyPool.js";
import { PersonReferenceMover, type PersonMerge } from "../../../shared/infrastructure/PersonReferenceMover.js";

// visits.addedBy is a user id and checkedOutBy is the printed name of whoever collected the child: both stay.
export async function mergeAttendancePerson(merge: PersonMerge) {
  const mover = new PersonReferenceMover(KyselyPool.getDb<DynamicDatabase>("attendance"), merge);
  await mover.move("visits", "personId");
  await mover.move("visits", "checkedInById");
  await mover.move("visits", "checkedOutById");
  await mover.move("headcounts", "enteredBy");
  return mover.counts();
}
