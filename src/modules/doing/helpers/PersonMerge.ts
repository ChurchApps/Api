import { KyselyPool, type DynamicDatabase } from "../../../shared/infrastructure/KyselyPool.js";
import { PersonReferenceMover, type PersonMerge } from "../../../shared/infrastructure/PersonReferenceMover.js";

interface AssignmentRow { id: string; status: string | null; declineReason: string | null }

const LABEL_LENGTH = 45;

// Rewrites the person references in a stored card or step-action JSON, matching known keys only: a legacy id is a
// short number that could appear anywhere else in the text.
export function repointJson(json: string, merge: PersonMerge): string | null {
  let changed = false;
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) value.forEach(visit);
    else if (value && typeof value === "object") {
      const item = value as Record<string, unknown>;
      if (item.personId === merge.loserId) {
        item.personId = merge.winnerId;
        if (typeof item.personLabel === "string") item.personLabel = merge.winnerName;
        changed = true;
      }
      if (item.assignedToType === "person" && item.assignedToId === merge.loserId) {
        item.assignedToId = merge.winnerId;
        if (typeof item.assignedToLabel === "string") item.assignedToLabel = merge.winnerName;
        changed = true;
      }
      Object.values(item).forEach(visit);
    }
  };
  let parsed: unknown;
  try { parsed = JSON.parse(json); } catch { return null; }
  visit(parsed);
  return changed ? JSON.stringify(parsed) : null;
}

export async function mergeDoingPerson(merge: PersonMerge) {
  const db = KyselyPool.getDb<DynamicDatabase>("doing");
  const { churchId, loserId } = merge;
  const mover = new PersonReferenceMover(db, merge);

  // Both asked to fill the same position: one slot, one person. An answer already given is not asked for again.
  // The dropped request's confirmation card closes itself on its next check, since its assignment is gone.
  await mover.moveUnique<AssignmentRow>("assignments", "personId", ["positionId"], {}, async (kept, dropped) => {
    if (kept.status !== "Unconfirmed" || (dropped.status !== "Accepted" && dropped.status !== "Declined")) return;
    kept.status = dropped.status;
    await db.updateTable("assignments").set({ status: dropped.status, declineReason: dropped.declineReason })
      .where("churchId", "=", churchId).where("id", "=", kept.id).execute();
  });
  await mover.moveUnique("blockoutDates", "personId", ["startDate", "endDate"]);
  await mover.moveUnique("schedulingPreferences", "personId", []);

  const label = merge.winnerName.slice(0, LABEL_LENGTH);
  await mover.move("tasks", "associatedWithId", { associatedWithType: "person" }, { associatedWithLabel: label });
  await mover.move("tasks", "createdById", { createdByType: "person" }, { createdByLabel: label });
  await mover.move("tasks", "assignedToId", { assignedToType: "person" }, { assignedToLabel: label });
  await mover.move("automationExecutions", "subjectId", { subjectType: "person" }, { subjectLabel: label });
  await mover.move("workflowSteps", "defaultAssignToId", { defaultAssignToType: "person" }, { defaultAssignToLabel: label });

  for (const [table, column] of [["tasks", "data"], ["workflowStepActions", "config"]]) {
    const rows = await db.selectFrom(table).select(["id", column]).where("churchId", "=", churchId).where(column, "like", `%"${loserId}"%`).execute();
    for (const row of rows) {
      const json = repointJson(row[column] as string, merge);
      if (json) await db.updateTable(table).set({ [column]: json }).where("churchId", "=", churchId).where("id", "=", row.id as string).execute();
    }
  }
  return mover.counts();
}
