import "reflect-metadata";
import assert from "node:assert/strict";
import { after, before, describe, it, mock } from "node:test";
import { sql } from "kysely";
import { sqliteFixture } from "../../../../__tests__/sqliteFixture.spec.js";

const db = sqliteFixture("messaging");
mock.module("../../db/index.js", { exports: { getDb: () => db } });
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
  });

  it("sets first, last and count", async () => {
    await new ConversationRepo().updateStats(CHURCH_ID, CONV_ID);
    const row = (await db.selectFrom("conversations" as never).selectAll().where("id" as never, "=", CONV_ID as never).executeTakeFirst()) as { firstPostId?: string; lastPostId?: string; postCount?: number | string };
    assert.equal(row.firstPostId, "tstconvstm1");
    assert.equal(row.lastPostId, "tstconvstm2");
    assert.equal(Number(row.postCount), 2);
  });

  it("rolls back an interrupted post before the next stats refresh", async () => {
    await assert.rejects(db.transaction().execute(async trx => {
      await sql`INSERT INTO messages (id, churchId, conversationId, messageType, content, timeSent)
        VALUES ('tstconvstm3', ${CHURCH_ID}, ${CONV_ID}, 'comment', 'c', '2026-10-01 10:10:00')`.execute(trx);
      throw new Error("interrupted");
    }), /interrupted/);
    const result = await sql<{ count: number }>`SELECT COUNT(*) AS count FROM messages WHERE id='tstconvstm3'`.execute(db);
    assert.equal(result.rows[0].count, 0);
  });

  it("updates a busy conversation independently of other churches' messages", async () => {
    await sql`INSERT INTO messages (id, churchId, conversationId, messageType, content, timeSent)
      VALUES ('tstconvstm3', ${CHURCH_ID}, ${CONV_ID}, 'comment', 'c', '2026-10-01 10:10:00')`.execute(db);
    await seedFiller();
    await new ConversationRepo().updateStats(CHURCH_ID, CONV_ID);
    const row = (await db.selectFrom("conversations" as never).selectAll().where("id" as never, "=", CONV_ID as never).executeTakeFirst()) as { firstPostId?: string; lastPostId?: string; postCount?: number | string };
    assert.equal(row.firstPostId, "tstconvstm1");
    assert.equal(row.lastPostId, "tstconvstm3");
    assert.equal(Number(row.postCount), 3 + BUSY_POSTS);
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
  for (let start = 0; start < FILLER_ROWS; start += 250) {
    const rows = [];
    for (let i = start; i < start + 250; i++) {
      // Half before the test conversation's first post, half after its last one.
      const time = new Date(base + (i < FILLER_ROWS / 2 ? i : i + FILLER_ROWS * 10) * 60000).toISOString().slice(0, 19).replace("T", " ");
      rows.push({ id: "tf" + String(i).padStart(9, "0"), churchId: FILLER_CHURCH_ID, conversationId: "tstconvsfc" + (i % 10), messageType: "comment", content: "f", timeSent: time });
    }
    await db.insertInto("messages" as never).values(rows as never).execute();
  }
}

async function cleanup() {
  await sql`DELETE FROM messages WHERE churchId IN (${CHURCH_ID}, ${FILLER_CHURCH_ID})`.execute(db);
  await sql`DELETE FROM conversations WHERE churchId = ${CHURCH_ID}`.execute(db);
}
