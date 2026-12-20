import { sql } from "kysely";
import { injectable } from "inversify";
import { UniqueIdHelper } from "@churchapps/apihelper";
import { getDb } from "../db/index.js";
import { Message } from "../models/index.js";
import { retryOnDeadlock } from "../../../shared/helpers/retryOnDeadlock.js";

const MAX_UNION_TERMS = 500;

@injectable()
export class MessageRepo {
  public async save(model: Message) {
    return model.id ? this.update(model) : this.create(model);
  }

  private async create(model: Message): Promise<Message> {
    model.id = UniqueIdHelper.shortId();
    // The saved model is returned and broadcast, so it carries the send time clients sort by.
    model.timeSent = new Date();
    await retryOnDeadlock(() => getDb().insertInto("messages").values({
      id: model.id,
      churchId: model.churchId,
      conversationId: model.conversationId,
      personId: model.personId,
      displayName: model.displayName,
      messageType: model.messageType,
      content: model.content,
      timeSent: sql`NOW()`
    }).execute());
    return model;
  }

  private async update(model: Message): Promise<Message> {
    await getDb().updateTable("messages").set({
      personId: model.personId,
      displayName: model.displayName,
      content: model.content,
      timeUpdated: sql`NOW()`
    }).where("id", "=", model.id).where("churchId", "=", model.churchId).execute();
    // The saved model is what gets broadcast, so it carries the edit time for the "(edited)" marker.
    model.timeUpdated = new Date();
    return model;
  }

  public async loadById(churchId: string, id: string): Promise<Message> {
    const result = (await getDb().selectFrom("messages").selectAll()
      .where("id", "=", id).where("churchId", "=", churchId).executeTakeFirst()) ?? null;
    return result || {};
  }

  public async loadByIds(churchId: string, ids: string[]) {
    if (!ids || ids.length === 0) return [];
    return getDb().selectFrom("messages").selectAll()
      .where("id", "in", ids)
      .where("churchId", "=", churchId)
      .execute();
  }

  public async loadForConversation(churchId: string, conversationId: string) {
    return getDb().selectFrom("messages").selectAll()
      .where("churchId", "=", churchId)
      .where("conversationId", "=", conversationId)
      .orderBy("timeSent")
      .execute();
  }

  public async loadLatestPerPerson(churchId: string, conversationId: string): Promise<Message[]> {
    const result = await sql<Message>`
      SELECT m.personId, m.messageType, m.content, m.timeSent
      FROM messages m
      INNER JOIN (
        SELECT personId, MAX(timeSent) AS maxTime FROM messages
        WHERE churchId=${churchId} AND conversationId=${conversationId} AND personId IS NOT NULL
        GROUP BY personId
      ) latest ON latest.personId=m.personId AND latest.maxTime=m.timeSent
      WHERE m.churchId=${churchId} AND m.conversationId=${conversationId}
    `.execute(getDb());
    return result.rows;
  }

  // One round trip for the same page of several conversations: each UNION ALL part is that
  // conversation's own page (newest first). Rows come back keyed by conversationId, newest first.
  public async loadForConversationsPaginated(
    churchId: string,
    conversationIds: string[],
    page: number = 1,
    limit: number = 20
  ): Promise<Map<string, Message[]>> {
    const result = new Map<string, Message[]>();
    if (conversationIds.length === 0) return result;
    const offset = (page - 1) * limit;
    // SQLite rejects a compound SELECT of more than 500 terms, so content with many conversations is read in batches.
    const rows: Message[] = [];
    for (let i = 0; i < conversationIds.length; i += MAX_UNION_TERMS) {
      const parts = conversationIds.slice(i, i + MAX_UNION_TERMS).map((conversationId) => sql`SELECT * FROM (SELECT * FROM messages WHERE churchId=${churchId} AND conversationId=${conversationId} ORDER BY timeSent DESC LIMIT ${limit} OFFSET ${offset}) AS pageRows`);
      rows.push(...(await sql<Message>`${sql.join(parts, sql` UNION ALL `)}`.execute(getDb())).rows);
    }
    for (const row of rows) {
      const list = result.get(row.conversationId);
      if (list) list.push(row);
      else result.set(row.conversationId, [row]);
    }
    const time = (row: Message) => (row.timeSent ? new Date(row.timeSent).getTime() : 0);
    result.forEach((list) => list.sort((a, b) => time(b) - time(a)));
    return result;
  }

  public async delete(churchId: string, id: string) {
    await getDb().deleteFrom("messages").where("id", "=", id).where("churchId", "=", churchId).execute();
  }

  protected rowToModel(data: Message): Message {
    return {
      id: data.id,
      churchId: data.churchId,
      conversationId: data.conversationId,
      displayName: data.displayName,
      timeSent: data.timeSent,
      messageType: data.messageType,
      content: data.content,
      personId: data.personId,
      timeUpdated: data.timeUpdated
    };
  }

  public convertToModel(data: Message) {
    return this.rowToModel(data);
  }

  public convertAllToModel(data: Message[]) {
    return data.map((d) => this.rowToModel(d));
  }
}
