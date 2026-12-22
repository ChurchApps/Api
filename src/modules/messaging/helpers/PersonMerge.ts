import { KyselyPool, type DynamicDatabase } from "../../../shared/infrastructure/KyselyPool.js";
import { PersonReferenceMover, type PersonMerge } from "../../../shared/infrastructure/PersonReferenceMover.js";
import { ConversationRepo } from "../repositories/ConversationRepo.js";
import type { Conversation } from "../models/index.js";

const NOTE_TYPES = ["person", "personConfidential"];

// Folds the two people's note threads of one type into one, moving the messages themselves so each note keeps its
// author, date and reactions. The person page shows one thread per type. Returns the surviving thread's id.
async function mergeNotes(merge: PersonMerge, contentType: string, preferredIds: (string | null | undefined)[]) {
  const db = KyselyPool.getDb<DynamicDatabase>("messaging");
  const { churchId, winnerId, loserId, winnerName, loserName } = merge;
  const threads = await db.selectFrom("conversations").select(["id", "contentId", "title"])
    .where("churchId", "=", churchId).where("contentType", "=", contentType).where("contentId", "in", [winnerId, loserId])
    .orderBy("dateCreated").execute() as Pick<Conversation, "id" | "contentId" | "title">[];
  // An earlier merge could leave a person showing the thread of someone since removed. Those notes come along too.
  const strays = preferredIds.filter((id) => id && !threads.some((t) => t.id === id));
  if (strays.length > 0) {
    const { getMembershipModuleGateway } = await import("../../../shared/modules/MembershipModuleGateway.js");
    const found = await db.selectFrom("conversations").select(["id", "contentId", "title"])
      .where("churchId", "=", churchId).where("contentType", "=", contentType).where("id", "in", strays).execute() as typeof threads;
    for (const thread of found) if (!thread.contentId || !(await getMembershipModuleGateway().loadPerson(churchId, thread.contentId))) threads.push(thread);
  }
  if (threads.length === 0) return null;
  const target = preferredIds.map((id) => id && threads.find((t) => t.id === id)).find(Boolean)
    || threads.find((t) => t.contentId === winnerId) || threads[0];

  if (target.contentId !== winnerId) {
    const title = target.title && loserName && target.title.startsWith(loserName) ? winnerName + target.title.slice(loserName.length) : target.title;
    await db.updateTable("conversations").set({ contentId: winnerId, title }).where("churchId", "=", churchId).where("id", "=", target.id).execute();
  }
  const others = threads.filter((t) => t !== target).map((t) => t.id);
  if (others.length > 0) {
    await db.updateTable("messages").set({ conversationId: target.id }).where("churchId", "=", churchId).where("conversationId", "in", others).execute();
    await db.updateTable("messageReactions").set({ conversationId: target.id }).where("churchId", "=", churchId).where("conversationId", "in", others).execute();
    await db.deleteFrom("conversations").where("churchId", "=", churchId).where("id", "in", others).execute();
    await new ConversationRepo().updateStats(churchId, target.id);
  }
  return target.id;
}

export async function mergeMessagingPerson(merge: PersonMerge, conversationIds: { winner?: string | null; loser?: string | null }) {
  const db = KyselyPool.getDb<DynamicDatabase>("messaging");
  const { churchId, winnerId, loserId } = merge;
  const mover = new PersonReferenceMover(db, merge);

  const conversationId = await mergeNotes(merge, "person", [conversationIds.winner, conversationIds.loser]);
  await mergeNotes(merge, "personConfidential", []);
  await mover.move("conversations", "contentId", { contentType: "privateMessage" });
  await mover.move("messages", "personId");
  await mover.moveUnique("messageReactions", "personId", ["messageId", "emoji"]);

  // Threads with the same third person stay separate: folding two private threads would interleave them.
  await mover.move("privateMessages", "fromPersonId");
  await mover.move("privateMessages", "toPersonId");
  await mover.move("privateMessages", "notifyPersonId");
  // The two profiles had written to each other. Nobody is left to notify.
  await db.updateTable("privateMessages").set({ notifyPersonId: null })
    .where("churchId", "=", churchId).where("fromPersonId", "=", winnerId).where("toPersonId", "=", winnerId).execute();

  await mover.move("notifications", "personId");
  await mover.move("notifications", "triggeredByPersonId");
  for (const contentType of NOTE_TYPES) {
    await mover.move("notifications", "contentId", { contentType });
    await mover.move("deliveryLogs", "contentId", { contentType });
  }
  const linkToLoser = new RegExp(`(/people/)${loserId.replace(/[^\w-]/g, "\\$&")}(?=[/?#]|$)`);
  const linked = await db.selectFrom("notifications").select(["id", "link"]).where("churchId", "=", churchId).where("link", "like", `%/people/${loserId}%`).execute() as { id: string; link: string }[];
  for (const row of linked) {
    if (!linkToLoser.test(row.link)) continue;
    await db.updateTable("notifications").set({ link: row.link.replace(linkToLoser, `$1${winnerId}`) }).where("churchId", "=", churchId).where("id", "=", row.id).execute();
  }

  await mover.moveUnique("notificationPreferences", "personId", []);
  await mover.moveUnique("notificationPreferenceOverrides", "personId", ["categoryKey", "channel"]);
  await mover.moveUnique("notificationEntityMutes", "personId", ["entityType", "entityId"]);
  await mover.move("devices", "personId");
  await mover.move("deliveryLogs", "personId");
  await mover.move("reminderSentLog", "personId");
  await mover.move("scheduledNotifications", "createdByPersonId");
  await mover.move("sentTexts", "recipientPersonId");
  await mover.move("sentTexts", "senderPersonId");
  return { ...mover.counts(), conversationId };
}
