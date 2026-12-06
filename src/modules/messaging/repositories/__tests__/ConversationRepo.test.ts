import "reflect-metadata";
jest.mock("../../db/index", () => ({ getDb: jest.fn() }));
// apihelper ships untransformed ESM; stub the only symbol ConversationRepo uses.
jest.mock("@churchapps/apihelper", () => ({ __esModule: true, UniqueIdHelper: { shortId: () => "cvs_generated" } }));

import { CompiledQuery, DatabaseConnection, DummyDriver, Kysely, MysqlAdapter, MysqlIntrospector, MysqlQueryCompiler, QueryResult } from "kysely";
import type { MessagingDatabase } from "../../db/DatabaseTypes.js";
import { ConversationRepo } from "../ConversationRepo.js";
import type { Conversation } from "../../models/index.js";

// Regression: rowToModel dropped allowAnonymousPosts, so undefined check always rejected anon posts despite db=true.
describe("ConversationRepo.convertToModel", () => {
  const repo = new ConversationRepo();

  it("preserves allowAnonymousPosts=true from the db row", () => {
    const model = repo.convertToModel({ id: "CVS1", churchId: "C1", allowAnonymousPosts: true });
    expect(model.allowAnonymousPosts).toBe(true);
  });

  it("preserves allowAnonymousPosts=false from the db row", () => {
    const model = repo.convertToModel({ id: "CVS1", churchId: "C1", allowAnonymousPosts: false });
    expect(model.allowAnonymousPosts).toBe(false);
  });

  it("coerces a truthy non-boolean (e.g. 1 from a BIT/TINYINT column) to boolean true", () => {
    const bitRow: Record<string, unknown> = { id: "CVS1", churchId: "C1", allowAnonymousPosts: 1 };
    const model = repo.convertToModel(bitRow as Conversation);
    expect(model.allowAnonymousPosts).toBe(true);
  });

  it("carries through the other persisted fields the model exposes", () => {
    const model = repo.convertToModel({
      id: "CVS1",
      churchId: "C1",
      contentType: "streamingLive",
      contentId: "STR1",
      title: "Chat",
      groupId: "GRP1",
      visibility: "public",
      firstPostId: "MSG1",
      lastPostId: "MSG2",
      postCount: 3,
      allowAnonymousPosts: true
    });
    expect(model).toMatchObject({
      groupId: "GRP1",
      visibility: "public",
      firstPostId: "MSG1",
      lastPostId: "MSG2",
      postCount: 3
    });
  });
});

// updateStats runs on every message post. Its subqueries must filter on churchId too, or MySQL cannot
// use idx_messages_churchId_conversationId and walks every message row. They also must not run inside the
// UPDATE, where they take shared locks on messages and deadlock with concurrent message inserts.
describe("ConversationRepo.updateStats", () => {
  const { getDb } = jest.requireMock("../../db/index");
  const statsRow = { firstPostId: "MSG1", lastPostId: "MSG2", postCount: 2 };

  it("reads the stats with one SELECT, then writes them with one UPDATE that does not read messages", async () => {
    const { db, queries } = capturingDb([statsRow]);
    getDb.mockReturnValue(db);
    await new ConversationRepo().updateStats("CVS1");
    expect(queries).toHaveLength(2);
    expect(queries[0].sql).toMatch(/^\s*SELECT/);
    expect(queries[0].sql).not.toMatch(/FOR UPDATE|LOCK IN SHARE MODE/i);
    expect(queries[0].sql).toMatch(/\(SELECT id FROM messages .* ORDER BY timeSent ASC, id ASC LIMIT 1\) AS firstPostId/);
    expect(queries[0].sql).toMatch(/\(SELECT id FROM messages .* ORDER BY timeSent DESC, id DESC LIMIT 1\) AS lastPostId/);
    expect(queries[0].sql).toMatch(/\(SELECT COUNT\(\*\) FROM messages .*\) AS postCount/);
    expect(queries[0].parameters).toEqual(["CVS1"]);
    expect(queries[1].sql).toMatch(/^\s*UPDATE conversations SET firstPostId=\?, lastPostId=\?, postCount=\?\s+WHERE id=\?/);
    expect(queries[1].sql).not.toMatch(/messages/);
    expect(queries[1].parameters).toEqual(["MSG1", "MSG2", 2, "CVS1"]);
  });

  it("scopes every messages subquery to the conversation's church so the composite index is used", async () => {
    const { db, queries } = capturingDb([statsRow]);
    getDb.mockReturnValue(db);
    await new ConversationRepo().updateStats("CVS1");
    const subqueries = queries[0].sql.match(/FROM messages (?:FORCE INDEX \([^)]*\) )?WHERE [^)]*/g) || [];
    expect(subqueries).toHaveLength(3);
    for (const where of subqueries) expect(where).toContain("churchId=c.churchId AND conversationId=c.id");
  });

  // ORDER BY timeSent ... LIMIT 1 otherwise lets MySQL walk idx_messages_timeSent over every church's messages.
  it("pins the first/last post lookups to the conversation index", async () => {
    const { db, queries } = capturingDb([statsRow]);
    getDb.mockReturnValue(db);
    await new ConversationRepo().updateStats("CVS1");
    const ordered = queries[0].sql.match(/FROM messages(?:(?!FROM messages).)*?ORDER BY timeSent/gs) || [];
    expect(ordered).toHaveLength(2);
    for (const q of ordered) expect(q).toContain("FROM messages FORCE INDEX (idx_messages_churchId_conversationId) WHERE");
  });
});

// A Kysely that compiles real MySQL but never connects; every statement it runs is recorded.
// Production: a burst of ~100 POST /messaging/conversations finished one after another, up to 18 s each.
// save() ran the global CALL cleanup() before every insert, and the saves queued behind it.
// Cleanup now runs from the 30-minute timer, so a save is just its own INSERT or UPDATE.
describe("ConversationRepo.save", () => {
  const { getDb } = jest.requireMock("../../db/index");

  it("creates a conversation with one INSERT and no cleanup call", async () => {
    const { db, queries } = capturingDb();
    getDb.mockReturnValue(db);
    const input = { churchId: "C1", contentType: "group", contentId: "G1", title: "Chat", groupId: "G1", visibility: "public", allowAnonymousPosts: false };
    const result = await new ConversationRepo().save({ ...input });
    expect(result).toEqual({ ...input, id: "cvs_generated" });
    expect(queries).toHaveLength(1);
    expect(queries[0].sql).toMatch(/^\s*insert into `conversations`/i);
    expect(queries.some((q) => /CALL\s+cleanup/i.test(q.sql))).toBe(false);
  });

  it("updates a conversation with one UPDATE and no cleanup call", async () => {
    const { db, queries } = capturingDb();
    getDb.mockReturnValue(db);
    const input = { id: "CVS1", churchId: "C1", title: "Chat", groupId: "G1", visibility: "hidden", allowAnonymousPosts: true };
    const result = await new ConversationRepo().save({ ...input });
    expect(result).toEqual(input);
    expect(queries).toHaveLength(1);
    expect(queries[0].sql).toMatch(/^\s*update `conversations`/i);
    expect(queries[0].parameters).toEqual(["Chat", "G1", "hidden", true, "CVS1", "C1"]);
  });

  it("cleanup() still calls the stored procedure", async () => {
    const { db, queries } = capturingDb();
    getDb.mockReturnValue(db);
    await new ConversationRepo().cleanup();
    expect(queries).toHaveLength(1);
    expect(queries[0].sql).toMatch(/^CALL cleanup\(\)$/);
  });

  it("cleanup() ignores a missing stored procedure", async () => {
    getDb.mockReturnValue({ getExecutor: () => { throw new Error("PROCEDURE cleanup does not exist"); } });
    await expect(new ConversationRepo().cleanup()).resolves.toBeUndefined();
  });
});

// ChurchAppsSupport#1344: the notification bell saves "subscription" marker messages ("on"/"off") into the
// note thread. The Notes page feed must leave them out, or each bell click shows up as an empty note.
describe("ConversationRepo.loadNotesFeed", () => {
  const { getDb } = jest.requireMock("../../db/index");

  it("excludes subscription marker messages while keeping notes with no messageType", async () => {
    const { db, queries } = capturingDb([]);
    getDb.mockReturnValue(db);
    await new ConversationRepo().loadNotesFeed("CHU1", ["person"], null, null, 25);
    expect(queries).toHaveLength(1);
    expect(queries[0].sql).toMatch(/\(`m`\.`messageType` is null or `m`\.`messageType` != \?\)/);
    expect(queries[0].parameters).toContain("subscription");
  });
});

function capturingDb(rows: Record<string, unknown>[] = []) {
  const queries: { sql: string; parameters: readonly unknown[] }[] = [];
  const driver = new DummyDriver();
  driver.acquireConnection = async (): Promise<DatabaseConnection> => ({
    executeQuery: async <R>(q: CompiledQuery): Promise<QueryResult<R>> => {
      queries.push({ sql: q.sql, parameters: q.parameters });
      return { rows: rows as R[] };
    },
    streamQuery: async function* () {}
  });
  const db = new Kysely<MessagingDatabase>({
    dialect: {
      createAdapter: () => new MysqlAdapter(),
      createDriver: () => driver,
      createIntrospector: (k) => new MysqlIntrospector(k),
      createQueryCompiler: () => new MysqlQueryCompiler()
    }
  });
  return { db, queries };
}
