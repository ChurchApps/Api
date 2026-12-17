import "reflect-metadata";
import assert from "node:assert/strict";
import { after, it, mock } from "node:test";
import { sqliteFixture } from "../../../../__tests__/sqliteFixture.spec.js";
import type { MessagingDatabase } from "../../db/DatabaseTypes.js";

const db = sqliteFixture<MessagingDatabase>("messaging");
after(() => db.destroy());
mock.module("../../db/index.js", { exports: { getDb: () => db } });
let nextId = "volunteer";
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: { shortId: () => nextId } } });
const { ReminderDefinitionRepo } = await import("../ReminderDefinitionRepo.js");
const repo = new ReminderDefinitionRepo();

it("preserves original single leader definitions, IDs, tenant boundaries, and scheduled plan lookups", async () => {
  const legacy = { churchId: "first", entityType: "plan", scopeId: "scope", recipientMode: "leaderGaps", enabled: true };
  await db.insertInto("reminderDefinitions").values([{ ...legacy, id: "leader" }, { ...legacy, id: "other", churchId: "second" }]).execute();
  assert.equal((await repo.loadForScope("first", "plan", "scope"))[0].id, "leader");
  await repo.save({ ...legacy, recipientMode: "assignments" });
  const rows = await repo.loadForScope("first", "plan", "scope");
  assert.deepEqual(rows.map(d => d.id).sort(), ["leader", "volunteer"]);
  const leader = await repo.load("first", "leader");
  assert.equal(leader.entityType, "plan");
  assert.equal(leader.scopeId, "scope");
  assert.equal(leader.recipientMode, "leaderGaps");
  assert.equal(await repo.load("second", "leader"), null);
  const enabled = await repo.loadAllEnabled();
  assert.equal(enabled.length, 3);
  assert(enabled.every(d => d.entityType === "plan" && d.scopeId === "scope"));
  assert.equal((await db.selectFrom("reminderDefinitions").select("entityType").where("id", "=", "other").executeTakeFirst()).entityType, "plan");
});

it("rolls back a legacy slot change when the volunteer insert fails", async () => {
  nextId = "conflict";
  const scope = { churchId: "third", entityType: "plan", scopeId: "unchanged" };
  await db.insertInto("reminderDefinitions").values({ ...scope, id: nextId, recipientMode: "leaderGaps" }).execute();
  await assert.rejects(repo.save({ ...scope, recipientMode: "assignments" }));
  const row = await db.selectFrom("reminderDefinitions").selectAll().where("id", "=", nextId).executeTakeFirst();
  assert.equal(row.entityType, "plan");
  assert.equal(row.recipientMode, "leaderGaps");
});
