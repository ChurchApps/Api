import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { CompiledQuery, DatabaseConnection, DummyDriver, Kysely, MysqlAdapter, MysqlIntrospector, MysqlQueryCompiler, QueryResult } from "kysely";
import { assertObjectContains } from "../../../../__tests__/assertHelpers.js";
import type { MessagingDatabase } from "../../db/DatabaseTypes.js";
import type { Conversation } from "../../models/index.js";

const getDb = mock.fn<(...a: unknown[]) => unknown>();
mock.module("../../db/index.js", { exports: { getDb } });
// apihelper ships untransformed ESM; stub the only symbol ConversationRepo uses.
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: { shortId: () => "cvs_generated" } } });

const { ConversationRepo } = await import("../ConversationRepo.js");

// Regression: rowToModel dropped allowAnonymousPosts, so undefined check always rejected anon posts despite db=true.
describe("ConversationRepo.convertToModel", () => {
  const repo = new ConversationRepo();

  it("preserves allowAnonymousPosts=true from the db row", () => {
    const model = repo.convertToModel({ id: "CVS1", churchId: "C1", allowAnonymousPosts: true });
    assert.equal(model.allowAnonymousPosts, true);
  });

  it("preserves allowAnonymousPosts=false from the db row", () => {
    const model = repo.convertToModel({ id: "CVS1", churchId: "C1", allowAnonymousPosts: false });
    assert.equal(model.allowAnonymousPosts, false);
  });

  it("coerces a truthy non-boolean (e.g. 1 from a BIT/TINYINT column) to boolean true", () => {
    const bitRow: Record<string, unknown> = { id: "CVS1", churchId: "C1", allowAnonymousPosts: 1 };
    const model = repo.convertToModel(bitRow as Conversation);
    assert.equal(model.allowAnonymousPosts, true);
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
    assertObjectContains(model, {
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
  const statsRow = { firstPostId: "MSG1", lastPostId: "MSG2", postCount: 2 };

  it("reads the stats with one SELECT, then writes them with one UPDATE that does not read messages", async () => {
    const { db, queries } = capturingDb([statsRow]);
    getDb.mock.mockImplementation(() => db);
    await new ConversationRepo().updateStats("C1", "CVS1");
    assert.equal(queries.length, 2);
    assert.match(queries[0].sql, /^\s*SELECT/);
    assert.doesNotMatch(queries[0].sql, /FOR UPDATE|LOCK IN SHARE MODE/i);
    assert.match(queries[0].sql, /\(SELECT (?:\/\*\+[^*]*\*\/ )?id FROM messages .* ORDER BY timeSent ASC, id ASC LIMIT 1\) AS firstPostId/);
    assert.match(queries[0].sql, /\(SELECT (?:\/\*\+[^*]*\*\/ )?id FROM messages .* ORDER BY timeSent DESC, id DESC LIMIT 1\) AS lastPostId/);
    assert.match(queries[0].sql, /\(SELECT COUNT\(\*\) FROM messages .*\) AS postCount/);
    assert.match(queries[0].sql, /WHERE c\.id=\? AND c\.churchId=\?/);
    assert.deepEqual(queries[0].parameters, ["CVS1", "C1"]);
    assert.match(queries[1].sql, /^\s*UPDATE conversations SET firstPostId=\?, lastPostId=\?, postCount=\?\s+WHERE id=\? AND churchId=\?/);
    assert.doesNotMatch(queries[1].sql, /messages/);
    assert.deepEqual(queries[1].parameters, ["MSG1", "MSG2", 2, "CVS1", "C1"]);
  });

  it("scopes every messages subquery to the conversation's church so the composite index is used", async () => {
    const { db, queries } = capturingDb([statsRow]);
    getDb.mock.mockImplementation(() => db);
    await new ConversationRepo().updateStats("C1", "CVS1");
    const subqueries = queries[0].sql.match(/FROM messages WHERE [^)]*/g) || [];
    assert.equal(subqueries.length, 3);
    for (const where of subqueries) assert.ok(where.includes("churchId=c.churchId AND conversationId=c.id"));
  });

  // ORDER BY timeSent ... LIMIT 1 otherwise lets MySQL walk idx_messages_timeSent over every church's messages.
  it("pins the first/last post lookups to the conversation index", async () => {
    const { db, queries } = capturingDb([statsRow]);
    getDb.mock.mockImplementation(() => db);
    await new ConversationRepo().updateStats("C1", "CVS1");
    const ordered = queries[0].sql.match(/SELECT \/\*\+[^*]*\*\/ id FROM messages WHERE[^)]*ORDER BY timeSent/g) || [];
    assert.equal(ordered.length, 2);
    for (const q of ordered) assert.ok(q.startsWith("SELECT /*+ INDEX(messages idx_messages_churchId_conversationId) */ id FROM messages WHERE"));
    // Production's messages table lacks this index; FORCE/USE INDEX on a missing index fails the statement,
    // an optimizer hint is ignored with a warning.
    assert.doesNotMatch(queries[0].sql, /(FORCE|USE) INDEX/);
  });
});

// A Kysely that compiles real MySQL but never connects; every statement it runs is recorded.
// Production: a burst of ~100 POST /messaging/conversations finished one after another, up to 18 s each.
// save() ran the global CALL cleanup() before every insert, and the saves queued behind it.
// Cleanup now runs from the 30-minute timer, so a save is just its own INSERT or UPDATE.
describe("ConversationRepo.save", () => {

  it("creates a conversation with one INSERT and no cleanup call", async () => {
    const { db, queries } = capturingDb();
    getDb.mock.mockImplementation(() => db);
    const input = { churchId: "C1", contentType: "group", contentId: "G1", title: "Chat", groupId: "G1", visibility: "public", allowAnonymousPosts: false };
    const result = await new ConversationRepo().save({ ...input });
    assert.deepEqual(result, { ...input, id: "cvs_generated" });
    assert.equal(queries.length, 1);
    assert.match(queries[0].sql, /^\s*insert into `conversations`/i);
    assert.equal(queries.some((q) => /CALL\s+cleanup/i.test(q.sql)), false);
  });

  it("updates a conversation with one UPDATE and no cleanup call", async () => {
    const { db, queries } = capturingDb();
    getDb.mock.mockImplementation(() => db);
    const input = { id: "CVS1", churchId: "C1", title: "Chat", groupId: "G1", visibility: "hidden", allowAnonymousPosts: true };
    const result = await new ConversationRepo().save({ ...input });
    assert.deepEqual(result, input);
    assert.equal(queries.length, 1);
    assert.match(queries[0].sql, /^\s*update `conversations`/i);
    assert.deepEqual(queries[0].parameters, ["Chat", "G1", "hidden", true, "CVS1", "C1"]);
  });

  it("cleanup() still calls the stored procedure", async () => {
    const { db, queries } = capturingDb();
    getDb.mock.mockImplementation(() => db);
    await new ConversationRepo().cleanup();
    assert.equal(queries.length, 1);
    assert.match(queries[0].sql, /^CALL cleanup\(\)$/);
  });

  it("cleanup() ignores a missing stored procedure", async () => {
    getDb.mock.mockImplementation(() => ({ getExecutor: () => { throw new Error("PROCEDURE cleanup does not exist"); } }));
    assert.equal(await new ConversationRepo().cleanup(), undefined);
  });
});

// ChurchAppsSupport#1344: the notification bell saves "subscription" marker messages ("on"/"off") into the
// note thread. The Notes page feed must leave them out, or each bell click shows up as an empty note.
describe("ConversationRepo.loadNotesFeed", () => {

  it("excludes subscription marker messages while keeping notes with no messageType", async () => {
    const { db, queries } = capturingDb([]);
    getDb.mock.mockImplementation(() => db);
    await new ConversationRepo().loadNotesFeed("CHU1", ["person"], null, null, 25);
    assert.equal(queries.length, 1);
    assert.match(queries[0].sql, /\(`m`\.`messageType` is null or `m`\.`messageType` != \?\)/);
    assert.ok(queries[0].parameters.includes("subscription"));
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
