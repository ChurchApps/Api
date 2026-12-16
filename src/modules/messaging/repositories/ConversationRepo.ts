import { demoStore } from "../../../shared/infrastructure/demo/ChurchStore.js";
import { createDemoResource, withDemoOwner } from "../../../shared/infrastructure/demo/PublicRouting.js";
import { sql } from "kysely";
import { injectable } from "inversify";
import { UniqueIdHelper } from "@churchapps/apihelper";
import { retryOnDeadlock } from "../../../shared/helpers/retryOnDeadlock.js";
import { getDb } from "../db/index.js";
import { Conversation } from "../models/index.js";

@injectable()
export class ConversationRepo {
  public async save(conversation: Conversation) {
    return conversation.id ? this.update(conversation) : this.create(conversation);
  }

  private async create(model: Conversation): Promise<Conversation> {
    model.id = UniqueIdHelper.shortId();
    await createDemoResource("conversation", model.id, model.churchId, () => getDb().insertInto("conversations").values({
      id: model.id,
      churchId: model.churchId,
      contentType: model.contentType,
      contentId: model.contentId,
      title: model.title,
      groupId: model.groupId,
      visibility: model.visibility,
      allowAnonymousPosts: model.allowAnonymousPosts,
      dateCreated: sql`NOW()`,
      postCount: 0
    }).execute());
    return model;
  }

  private async update(model: Conversation): Promise<Conversation> {
    await getDb().updateTable("conversations").set({
      title: model.title,
      groupId: model.groupId,
      visibility: model.visibility,
      allowAnonymousPosts: model.allowAnonymousPosts
    }).where("id", "=", model.id).where("churchId", "=", model.churchId).execute();
    return model;
  }

  // Runs from the 30-minute timer. It used to run before every save, and a burst of new conversations
  // queued behind it for up to 18 s.
  public async cleanup() {
    // The optional legacy MySQL procedure has no equivalent on a directory file.
    if (demoStore()?.sqliteDirectory) return;
    try {
      await sql`CALL cleanup()`.execute(getDb());
    } catch {
      // Stored procedure may not exist in every environment.
    }
  }

  public async loadByIds(churchId: string, ids: string[]) {
    if (!ids || ids.length === 0) return [];
    return getDb().selectFrom("conversations")
      .select([
        "id", "churchId", "contentType", "contentId", "visibility", "allowAnonymousPosts", "firstPostId", "lastPostId", "postCount"
      ])
      .where("churchId", "=", churchId)
      .where("id", "in", ids)
      .execute();
  }

  public async loadPosts(churchId: string, groupIds: string[]) {
    if (!groupIds || groupIds.length === 0) return [];
    return getDb().selectFrom("conversations as c")
      .innerJoin("messages as fp", "fp.id", "c.firstPostId")
      .innerJoin("messages as lp", "lp.id", "c.lastPostId")
      .select(["c.contentType", "c.contentId", "c.groupId", "c.id", "c.firstPostId", "c.lastPostId", "c.postCount"])
      .where("c.churchId", "=", churchId)
      .where("c.groupId", "in", groupIds)
      .where("lp.timeSent", ">", sql<Date>`DATE_SUB(NOW(), INTERVAL 365 DAY)`)
      .execute();
  }

  // Newest-first notes across every record of the given note types, for the admin Notes page. Keyset
  // paged on (timeSent, id) so equal timestamps never repeat or drop a row between pages.
  public async loadNotesFeed(churchId: string, contentTypes: string[], contentIds: string[] | null, before: { timeSent: Date; id: string } | null, limit: number) {
    if (contentTypes.length === 0 || (contentIds && contentIds.length === 0)) return [];
    let q = getDb().selectFrom("messages as m")
      .innerJoin("conversations as c", (join) => join.onRef("c.id", "=", "m.conversationId").onRef("c.churchId", "=", "m.churchId"))
      .select([
        "m.id as messageId", "m.conversationId", "c.contentType", "c.contentId", "m.personId", "m.displayName", "m.timeSent", "m.content"
      ])
      .where("m.churchId", "=", churchId)
      .where("c.contentType", "in", contentTypes)
      // The notification bell's "subscription" markers live in the thread but are not notes.
      .where((eb) => eb.or([eb("m.messageType", "is", null), eb("m.messageType", "!=", "subscription")]));
    if (contentIds) q = q.where("c.contentId", "in", contentIds);
    if (before) {
      q = q.where((eb) => eb.or([
        eb("m.timeSent", "<", before.timeSent),
        eb.and([eb("m.timeSent", "=", before.timeSent), eb("m.id", "<", before.id)])
      ]));
    }
    return q.orderBy("m.timeSent", "desc").orderBy("m.id", "desc").limit(limit).execute();
  }

  public async loadById(churchId: string, id: string) {
    return (await getDb().selectFrom("conversations").selectAll()
      .where("id", "=", id).where("churchId", "=", churchId).executeTakeFirst()) ?? null;
  }

  public async loadByIdOnly(id: string) {
    return withDemoOwner("conversation", id, async () => (await getDb().selectFrom("conversations").selectAll()
      .where("id", "=", id).executeTakeFirst()) ?? null);
  }

  public async loadForContent(churchId: string, contentType: string, contentId: string) {
    return getDb().selectFrom("conversations").selectAll()
      .where("churchId", "=", churchId)
      .where("contentType", "=", contentType)
      .where("contentId", "=", contentId)
      .orderBy("dateCreated", "desc")
      .execute();
  }

  // One row per conversation for a batch of records of one type, for list screens that show a message count.
  public async loadCountsForContent(churchId: string, contentType: string, contentIds: string[]) {
    if (!contentIds || contentIds.length === 0) return [];
    return getDb().selectFrom("conversations")
      .select(["id", "contentId", "postCount"])
      .where("churchId", "=", churchId)
      .where("contentType", "=", contentType)
      .where("contentId", "in", contentIds)
      .orderBy("dateCreated", "desc")
      .execute();
  }

  public async loadCurrent(churchId: string, contentType: string, contentId: string) {
    const cutOff = new Date();
    cutOff.setDate(cutOff.getDate() - 1);
    return (await getDb().selectFrom("conversations").selectAll()
      .where("churchId", "=", churchId)
      .where("contentType", "=", contentType)
      .where("contentId", "=", contentId)
      .where("dateCreated", ">=", cutOff)
      .orderBy("dateCreated", "desc")
      .limit(1)
      .executeTakeFirst()) ?? null;
  }

  public async loadHostConversation(churchId: string, mainConversationId: string) {
    const result = await getDb().selectFrom("conversations as c")
      .innerJoin("conversations as c2", (join) =>
        join.onRef("c2.churchId", "=", "c.churchId")
          .on("c2.contentType", "=", "streamingLiveHost")
          .onRef("c2.contentId", "=", "c.contentId"))
      .selectAll("c2")
      .where("c.id", "=", mainConversationId)
      .where("c.churchId", "=", churchId)
      .limit(1)
      .executeTakeFirst();
    return result;
  }

  public async updateStats(churchId: string, conversationId: string) {
    // Was `CALL updateConversationStats(...)`, a procedure that exists in no environment, so lastPostId
    // never moved off whatever the seed data set and every conversation preview came back empty.
    // churchId=c.churchId lets the subqueries use idx_messages_churchId_conversationId; on conversationId
    // alone they walked every message in the table while holding the conversation row lock.
    try {
      // Read the stats with a plain SELECT: as subqueries of the UPDATE they took shared locks on
      // messages and deadlocked with concurrent message inserts.
      // INDEX hint: for ORDER BY timeSent ... LIMIT 1 MySQL prefers idx_messages_timeSent and walks the
      // whole table's messages in time order until it meets this conversation (400k rows read, ~2 s, for
      // a 750-post conversation in the middle of the table). The conversation's own range plus a filesort
      // of its rows reads only those rows. Same ORDER BY, so the same first/last post.
      // An optimizer hint, not FORCE INDEX: production's messages table lacks this index, and FORCE INDEX
      // on a missing index fails the statement ("Key ... doesn't exist"); the hint is ignored with a warning.
      const stats = await sql<{ firstPostId: string | null; lastPostId: string | null; postCount: number }>`
        SELECT
          (SELECT /*+ INDEX(messages idx_messages_churchId_conversationId) */ id FROM messages WHERE churchId=c.churchId AND conversationId=c.id ORDER BY timeSent ASC, id ASC LIMIT 1) AS firstPostId,
          (SELECT /*+ INDEX(messages idx_messages_churchId_conversationId) */ id FROM messages WHERE churchId=c.churchId AND conversationId=c.id ORDER BY timeSent DESC, id DESC LIMIT 1) AS lastPostId,
          (SELECT COUNT(*) FROM messages WHERE churchId=c.churchId AND conversationId=c.id) AS postCount
        FROM conversations c
        WHERE c.id=${conversationId} AND c.churchId=${churchId}
      `.execute(getDb());
      if (!stats.rows[0]) return;
      const { firstPostId, lastPostId, postCount } = stats.rows[0];
      await retryOnDeadlock(() => sql`
        UPDATE conversations SET firstPostId=${firstPostId}, lastPostId=${lastPostId}, postCount=${postCount}
        WHERE id=${conversationId} AND churchId=${churchId}
      `.execute(getDb()));
    } catch (e) {
      console.error("Failed to update conversation stats", conversationId, e);
    }
  }

  public async delete(churchId: string, id: string) {
    await getDb().deleteFrom("conversations").where("id", "=", id).where("churchId", "=", churchId).execute();
  }

  protected rowToModel(data: Conversation): Conversation {
    return {
      id: data.id,
      churchId: data.churchId,
      contentType: data.contentType,
      contentId: data.contentId,
      title: data.title,
      dateCreated: data.dateCreated,
      groupId: data.groupId,
      visibility: data.visibility,
      firstPostId: data.firstPostId,
      lastPostId: data.lastPostId,
      postCount: data.postCount,
      allowAnonymousPosts: !!data.allowAnonymousPosts
    };
  }

  public convertToModel(data: Conversation) {
    return data ? this.rowToModel(data) : null;
  }

  public convertAllToModel(data: Conversation[]) {
    return data.map((d) => this.rowToModel(d));
  }
}
