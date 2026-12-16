import "reflect-metadata";
import assert from "node:assert/strict";
import { after, before, describe, it, mock } from "node:test";
import fs from "fs";
import path from "path";
import { Kysely, MysqlDialect, sql } from "kysely";
import { createPool } from "mysql2";

// Production log: POST /messaging/messages hit ER_LOCK_DEADLOCK on the message insert even with retries.
// updateStats ran an UPDATE whose subqueries scanned messages, taking shared next-key locks that
// block a concurrent insert into the same table. Stats must be read without locking messages.

// The real messaging database, without pulling in Environment/apihelper (ESM-only in Jest).
const db = buildDb();
const other = buildDb();
let current: Kysely<never> = db;

mock.module("../../db/index.js", { exports: { getDb: () => current } });
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: { shortId: () => "gen" } } });

const { ConversationRepo } = await import("../ConversationRepo.js");

const CHURCH_ID = "tstconvst";
const CONV_ID = "tstconvstc1";
// Other churches' messages around the test conversation in time, so idx_messages_timeSent looks attractive.
const FILLER_CHURCH_ID = "tstconvsf";
const FILLER_ROWS = 20000;
const BUSY_POSTS = 500;

describe("ConversationRepo.updateStats", () => {
  before(async () => {
    await cleanup();
    await db.insertInto("conversations" as never).values({ id: CONV_ID, churchId: CHURCH_ID, contentType: "test", contentId: "x", postCount: 0 } as never).execute();
    await db.insertInto("messages" as never).values([
      { id: "tstconvstm1", churchId: CHURCH_ID, conversationId: CONV_ID, messageType: "comment", content: "a", timeSent: "2026-10-01 10:00:00" },
      { id: "tstconvstm2", churchId: CHURCH_ID, conversationId: CONV_ID, messageType: "comment", content: "b", timeSent: "2026-10-01 10:05:00" }
    ] as never).execute();
  });

  after(async () => {
    await cleanup();
    await db.destroy();
    await other.destroy();
  });

  it("sets first, last and count", async () => {
    current = db;
    await new ConversationRepo().updateStats(CHURCH_ID, CONV_ID);
    const row = (await db.selectFrom("conversations" as never).selectAll().where("id" as never, "=", CONV_ID as never).executeTakeFirst()) as { firstPostId?: string; lastPostId?: string; postCount?: number | string };
    assert.equal(row.firstPostId, "tstconvstm1");
    assert.equal(row.lastPostId, "tstconvstm2");
    assert.equal(Number(row.postCount), 2);
  });

  it("does not lock messages against a concurrent insert", async () => {
    let insertError: string | null = null;
    await db.transaction().execute(async (trx) => {
      current = trx;
      await new ConversationRepo().updateStats(CHURCH_ID, CONV_ID);
      // While updateStats' transaction is still open, another connection posts to the same conversation.
      await other.connection().execute(async (conn) => {
        await sql`SET SESSION innodb_lock_wait_timeout = 1`.execute(conn);
        try {
          await conn.insertInto("messages" as never).values({ id: "tstconvstm3", churchId: CHURCH_ID, conversationId: CONV_ID, messageType: "comment", content: "c", timeSent: "2026-10-01 10:10:00" } as never).execute();
        } catch (e) {
          const err = e as { code?: string; message?: string };
          insertError = err.code || err.message;
        }
      });
    });
    current = db;
    assert.equal(insertError, null);
  });

  // Production (2026-11-29..12-06): stats was 79% of slow POST /messaging/messages time, p50 ~1.9 s even for
  // conversations of 500-750 posts. For ORDER BY timeSent LIMIT 1 MySQL walked idx_messages_timeSent across
  // every church's messages instead of reading this conversation's rows.
  it("reads only the conversation's rows, not the whole table in time order", { timeout: 120000 }, async () => {
    await seedFiller();
    current = db;
    let rowsRead = 0;
    await db.connection().execute(async (conn) => {
      current = conn;
      await sql`FLUSH STATUS`.execute(conn);
      await new ConversationRepo().updateStats(CHURCH_ID, CONV_ID);
      const status = await sql<{ Variable_name: string; Value: string }>`SHOW SESSION STATUS WHERE Variable_name IN ('Handler_read_next', 'Handler_read_prev')`.execute(conn);
      rowsRead = status.rows.reduce((sum, r) => sum + Number(r.Value), 0);
    });
    current = db;
    const row = (await db.selectFrom("conversations" as never).selectAll().where("id" as never, "=", CONV_ID as never).executeTakeFirst()) as { firstPostId?: string; lastPostId?: string; postCount?: number | string };
    assert.equal(row.firstPostId, "tstconvstm1");
    assert.equal(row.lastPostId, "tstconvstm3");
    assert.equal(Number(row.postCount), 3 + BUSY_POSTS);
    // Three range reads of this conversation's 503 rows; the time-ordered walk reads the ~10,000 filler rows
    // on each side of it.
    assert.ok(rowsRead < 2000, `rowsRead ${rowsRead}`);
  });

  // Production (2026-12-06..12-13): ~89,600 "Failed to update conversation stats ... Key
  // 'idx_messages_churchId_conversationId' doesn't exist in table 'messages'". Production's messages table
  // does not carry that index, and a FORCE INDEX naming a missing index fails the whole statement, so no
  // conversation's first/last post or count moved. Stats must still update without that index.
  it("still updates the stats when messages has no idx_messages_churchId_conversationId", async () => {
    current = db;
    await sql`UPDATE conversations SET firstPostId=NULL, lastPostId=NULL, postCount=0 WHERE id=${CONV_ID}`.execute(db);
    const expected = await sql<{ firstPostId: string; lastPostId: string; postCount: number }>`
      SELECT
        (SELECT id FROM messages WHERE conversationId=${CONV_ID} ORDER BY timeSent ASC, id ASC LIMIT 1) AS firstPostId,
        (SELECT id FROM messages WHERE conversationId=${CONV_ID} ORDER BY timeSent DESC, id DESC LIMIT 1) AS lastPostId,
        (SELECT COUNT(*) FROM messages WHERE conversationId=${CONV_ID}) AS postCount
    `.execute(db);
    await sql`ALTER TABLE messages DROP INDEX idx_messages_churchId_conversationId`.execute(db);
    const errors: unknown[] = [];
    const errorMock = mock.method(console, "error", (...args: unknown[]) => { errors.push(args); });
    try {
      await new ConversationRepo().updateStats(CHURCH_ID, CONV_ID);
    } finally {
      errorMock.mock.restore();
      await sql`CREATE INDEX idx_messages_churchId_conversationId ON messages (churchId, conversationId)`.execute(db);
    }
    assert.equal(errors.length, 0, `updateStats logged ${errors.length} error(s)`);
    const row = (await db.selectFrom("conversations" as never).selectAll().where("id" as never, "=", CONV_ID as never).executeTakeFirst()) as { firstPostId?: string; lastPostId?: string; postCount?: number | string };
    assert.equal(row.firstPostId, expected.rows[0].firstPostId);
    assert.equal(row.lastPostId, expected.rows[0].lastPostId);
    assert.equal(Number(row.postCount), Number(expected.rows[0].postCount));
  });
});

async function seedFiller() {
  // A busy conversation: posts between its first (10:00) and last (10:10) message.
  const busy = [];
  for (let i = 0; i < BUSY_POSTS; i++) {
    const time = new Date(Date.parse("2026-10-01T10:01:00Z") + i * 1000).toISOString().slice(0, 19).replace("T", " ");
    busy.push({ id: "tb" + String(i).padStart(9, "0"), churchId: CHURCH_ID, conversationId: CONV_ID, messageType: "comment", content: "b", timeSent: time });
  }
  await db.insertInto("messages" as never).values(busy as never).execute();
  const base = Date.parse("2026-09-01T00:00:00Z");
  for (let start = 0; start < FILLER_ROWS; start += 2000) {
    const rows = [];
    for (let i = start; i < start + 2000; i++) {
      // Half before the test conversation's first post, half after its last one.
      const time = new Date(base + (i < FILLER_ROWS / 2 ? i : i + FILLER_ROWS * 10) * 60000).toISOString().slice(0, 19).replace("T", " ");
      rows.push({ id: "tf" + String(i).padStart(9, "0"), churchId: FILLER_CHURCH_ID, conversationId: "tstconvsfc" + (i % 10), messageType: "comment", content: "f", timeSent: time });
    }
    await db.insertInto("messages" as never).values(rows as never).execute();
  }
  await sql`ANALYZE TABLE messages`.execute(db);
}

async function cleanup() {
  await sql`DELETE FROM messages WHERE churchId IN (${CHURCH_ID}, ${FILLER_CHURCH_ID})`.execute(db);
  await sql`DELETE FROM conversations WHERE churchId = ${CHURCH_ID}`.execute(db);
}

function buildDb(): Kysely<never> {
  const url = new URL(connectionString());
  return new Kysely<never>({
    dialect: new MysqlDialect({
      pool: createPool({
        host: url.hostname,
        port: url.port ? parseInt(url.port, 10) : 3306,
        database: url.pathname.replace(/^\//, ""),
        user: decodeURIComponent(url.username),
        password: decodeURIComponent(url.password),
        connectionLimit: 2
      })
    })
  });
}

function connectionString() {
  if (process.env.MESSAGING_CONNECTION_STRING) return process.env.MESSAGING_CONNECTION_STRING;
  const envFile = path.resolve(import.meta.dirname, "../../../../../.env");
  const match = fs.readFileSync(envFile, "utf8").match(/^MESSAGING_CONNECTION_STRING=(.*)$/m);
  if (!match) throw new Error("MESSAGING_CONNECTION_STRING not found in Api/.env");
  return match[1].trim();
}
