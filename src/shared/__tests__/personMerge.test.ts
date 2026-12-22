import "reflect-metadata";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, beforeEach, describe, it, mock } from "node:test";
import { sql, type Kysely } from "kysely";
import type { AuthenticatedUser } from "@churchapps/apihelper";

// The real church store and shared directory on scratch SQLite files, so the merge runs through the production
// table routing, column rules and unique indexes.
const home = mkdtempSync(join(tmpdir(), "person-merge-"));
const root = resolve(import.meta.dirname, "../../..");
const layoutFile = join(root, "tools/shared-trial/tenants-v1.json");
mkdirSync(join(home, "churches"));
Object.assign(process.env, { ENVIRONMENT: "selfhost", SELF_HOSTED: "1", STORE_DIR: join(home, "churches"), STORE_LAYOUT: layoutFile, FILE_STORE: "disk", JWT_SECRET: "x".repeat(32), ENCRYPTION_KEY: "x".repeat(32) });

const { execute } = createRequire(import.meta.url)(join(root, "deploy/church-store/store.cjs"));
const { upgrade } = await import(join(root, "tools/shared-trial/schema.mjs"));
const { directory } = await import(join(root, "deploy/demo-directory/service.mjs"));
const { installLocalDirectory } = await import("../infrastructure/localSQLite.js");
const { registerLocalWorker, demoStore } = await import("../infrastructure/demo/ChurchStore.js");
const { KyselyPool } = await import("../infrastructure/KyselyPool.js");
const { WebhookDispatcher } = await import("../webhooks/index.js");
const { FileStorageHelper } = await import("@churchapps/apihelper");
const { Repos } = await import("../../modules/membership/repositories/index.js");
const { PersonMergeHelper, PersonMergeNotFound } = await import("../../modules/membership/helpers/PersonMergeHelper.js");
const { CustomerRepo } = await import("../../modules/giving/repositories/CustomerRepo.js");
const { getMessagingModuleGateway } = await import("../modules/index.js");

type Row = Record<string, unknown>;
interface Column { name: string; kind: string; required: boolean; def: string | null }
interface Table { module: string; name: string; columns: Column[] }
const layout: Table[] = JSON.parse(readFileSync(layoutFile, "utf8"));

const W = "WINNERperso";
const L = "LOSERperson";
const X = "OTHERperson";
const KID = "LOSERkid001";
const HW = "HOUSEwinner";
const HL = "HOUSEloser0";

let church = "";
let seq = 0;
let failCommit = false;
let emitted: { event: string; payload: Row }[] = [];
const id = (prefix: string) => prefix + String(++seq).padStart(10, "0");
const db = (module: string) => KyselyPool.getDb<Record<string, Row>>(module) as Kysely<Record<string, Row>>;
const add = async (module: string, table: string, row: Row) => {
  const values: Row = { id: id("r"), churchId: church, ...row };
  for (const c of layout.find((t) => t.module === module && t.name === table).columns) {
    if (c.required && c.def === null && values[c.name] === undefined) values[c.name] = /date|time/.test(c.kind) ? "2026-01-01 00:00:00" : /char|text/.test(c.kind) ? "x" : 0;
  }
  await db(module).insertInto(table).values(values).execute();
  return values.id as string;
};
const rows = (module: string, table: string) => db(module).selectFrom(table).selectAll().execute() as Promise<Row[]>;
const byId = async (module: string, table: string, rowId: string) => (await rows(module, table)).find((r) => r.id === rowId);
const inChurch = <T>(fn: () => Promise<T>) => demoStore().runOwned(church, fn);
const au = () => ({ id: "USERstaff01", personId: X, churchId: church }) as unknown as AuthenticatedUser;
const merge = (extra: Partial<Parameters<typeof PersonMergeHelper.merge>[2]> = {}) =>
  PersonMergeHelper.merge(new Repos(), au(), { winnerId: W, loserId: L, managedFormIds: ["FORMmanaged"], ipAddress: "10.0.0.1", ...extra });

// Every single-column reference that simply follows the person. Each gets a row for the removed person.
const MOVED: [module: string, table: string, column: string, extra?: Row][] = [
  ["membership", "apiKeys", "personId", { userId: "USERl", name: "k", hashedKey: "h", prefix: "p", createdAt: "2026-01-01 00:00:00" }],
  ["membership", "formSubmissions", "contentId", { contentType: "person", formId: "f" }],
  ["membership", "formSubmissions", "submittedBy", { contentType: "form", contentId: "f", formId: "f" }],
  ["membership", "formSubmissions", "revisedBy", { contentType: "form", contentId: "f", formId: "f" }],
  ["membership", "groupJoinRequests", "personId", { groupId: "g8", status: "declined", requestDate: "2026-01-01 00:00:00" }],
  ["membership", "groupJoinRequests", "decidedBy", { groupId: "g8", personId: X, status: "approved", requestDate: "2026-01-01 00:00:00" }],
  ["membership", "groupMemberHistory", "personId", { groupId: "g8", action: "joined", actionDate: "2026-01-01 00:00:00" }],
  ["membership", "groupMembers", "personId", { groupId: "g8" }],
  ["membership", "householdPickupPeople", "personId", { householdId: "h9", name: "n", status: "blocked" }],
  ["membership", "listMembers", "personId", { listId: "list8" }],
  ["membership", "lists", "createdByPersonId", { name: "l" }],
  ["membership", "memberPermissions", "memberId", { contentType: "form", contentId: "FORMmanaged", action: "view" }],
  ["membership", "notes", "contentId", { contentType: "person", contents: "n" }],
  ["membership", "notes", "addedBy", { contentType: "group", contentId: "g8", contents: "n" }],
  ["membership", "customFieldValues", "entityId", { entityType: "person", fieldId: "field8", fieldKey: "k8", value: "v" }],
  ["membership", "personFieldValues", "personId", { fieldId: "field8", value: "v" }],
  ["membership", "visibilityPreferences", "personId", { address: "everyone" }],
  ["attendance", "visits", "personId", { visitDate: "2026-01-04" }],
  ["attendance", "visits", "personId", { visitDate: "2026-01-11 00:00:00" }],
  ["attendance", "visits", "checkedInById", { personId: X }],
  ["attendance", "visits", "checkedOutById", { personId: X }],
  ["attendance", "headcounts", "enteredBy", { value: 4 }],
  ["doing", "assignments", "personId", { positionId: "pos8", status: "Accepted" }],
  ["doing", "blockoutDates", "personId", { startDate: "2026-05-01", endDate: "2026-05-02" }],
  ["doing", "schedulingPreferences", "personId", { maxPerMonth: 2 }],
  ["doing", "tasks", "associatedWithId", { associatedWithType: "person", associatedWithLabel: "Lou Loser" }],
  ["doing", "tasks", "createdById", { createdByType: "person", createdByLabel: "Lou Loser" }],
  ["doing", "tasks", "assignedToId", { assignedToType: "person", assignedToLabel: "Lou Loser" }],
  ["doing", "automationExecutions", "subjectId", { subjectType: "person", subjectLabel: "Lou Loser" }],
  ["doing", "workflowSteps", "defaultAssignToId", { defaultAssignToType: "person", defaultAssignToLabel: "Lou Loser" }],
  ["giving", "customers", "personId", { provider: "stripe" }],
  ["giving", "donations", "personId", { amount: 5, donationDate: "2026-01-01", status: "complete" }],
  ["giving", "donations", "personId", { amount: 6, donationDate: "2026-01-01 00:00:00", status: "failed" }],
  ["giving", "donations", "enteredBy", { amount: 5, personId: X }],
  ["giving", "pledges", "personId", { campaignId: "camp8", amount: 5 }],
  ["giving", "subscriptions", "personId", { customerId: "cus8" }],
  ["content", "eventRsvps", "personId", { eventId: "ev8", occurrenceStart: "2026-02-01 10:00:00", response: "yes" }],
  ["content", "registrations", "personId", { eventId: "ev8", status: "confirmed" }],
  ["content", "registrationMembers", "personId", { registrationId: "reg8" }],
  ["content", "registrationPayments", "personId", { registrationId: "reg8", amount: 5 }],
  ["content", "events", "requestedBy", { title: "e" }],
  ["content", "events", "resolvedBy", { title: "e" }],
  ["content", "eventBookings", "requestedBy", { eventId: "ev8" }],
  ["content", "eventBookings", "resolvedBy", { eventId: "ev8" }],
  ["content", "posts", "authorId", { title: "p", slug: "s8" }],
  ["content", "files", "contentId", { contentType: "person", fileName: "a.pdf", externalId: "kept" }],
  ["content", "links", "linkData", { category: "personLink", url: "https://example.com", linkType: "url", text: "t" }],
  ["messaging", "messages", "personId", { conversationId: "conv8", content: "c" }],
  ["messaging", "messageReactions", "personId", { messageId: "m8", conversationId: "conv8", emoji: "+1" }],
  ["messaging", "notifications", "personId", { contentType: "task", contentId: "t" }],
  ["messaging", "notifications", "triggeredByPersonId", { personId: X, contentType: "task", contentId: "t" }],
  ["messaging", "notifications", "contentId", { personId: X, contentType: "personConfidential", link: `https://admin.example.com/people/${L}?view=notes` }],
  ["messaging", "notificationPreferences", "personId", { allowPush: 1 }],
  ["messaging", "notificationPreferenceOverrides", "personId", { categoryKey: "c8", channel: "push", optedIn: 1 }],
  ["messaging", "notificationEntityMutes", "personId", { entityType: "group", entityId: "g8", level: "none" }],
  ["messaging", "deliveryLogs", "personId", { contentType: "notification", contentId: "n8", deliveryMethod: "push", success: 1, attemptTime: "2026-01-01 00:00:00" }],
  ["messaging", "deliveryLogs", "contentId", { personId: X, contentType: "person", deliveryMethod: "push", success: 1, attemptTime: "2026-01-01 00:00:00" }],
  ["messaging", "devices", "personId", { appName: "a", deviceId: "d8" }],
  ["messaging", "reminderSentLog", "personId", { occurrenceId: "o8", entityType: "event", entityId: "e8", channel: "push", idempotencyKey: "key8", status: "sent" }],
  ["messaging", "scheduledNotifications", "createdByPersonId", { audience: "all", title: "t", message: "m", sendAt: "2026-01-01 00:00:00", status: "sent" }],
  ["messaging", "sentTexts", "recipientPersonId", { message: "m" }],
  ["messaging", "sentTexts", "senderPersonId", { message: "m" }]
];

// Columns that look like people but are not, or are history on purpose.
const NOT_MOVED: Record<string, string> = {
  "membership.forms.autoCreatePerson": "setting",
  "content.registrationSelectionChoices.registrationMemberId": "registrationMembers row",
  "attendance.visits.addedBy": "user id",
  "attendance.visits.checkedOutBy": "typed name",
  "membership.churchCustomizations.updatedBy": "user id",
  "membership.webhooks.createdBy": "user id",
  "membership.roleMembers.addedBy": "user id",
  "giving.donationBatches.closedBy": "user id",
  "messaging.privateMessages.fromPersonId": "private messages stay with the removed person",
  "messaging.privateMessages.toPersonId": "private messages stay with the removed person",
  "messaging.privateMessages.notifyPersonId": "private messages stay with the removed person"
};

// Where the removed person's id is still found, as table.column.
async function references() {
  const found: string[] = [];
  for (const table of layout) {
    for (const row of await rows(table.module, table.name)) {
      for (const [column, value] of Object.entries(row)) if (JSON.stringify(value ?? null).includes(L)) found.push(`${table.module}.${table.name}.${column}`);
    }
  }
  return found.sort();
}

async function addPeople() {
  await add("membership", "households", { id: HW, name: "Winner" });
  await add("membership", "households", { id: HL, name: "Loser" });
  await add("membership", "people", { id: W, displayName: "Wendy Winner", firstName: "Wendy", lastName: "Winner", email: "w@example.com", householdId: HW, removed: false });
  await add("membership", "people", { id: L, displayName: "Lou Loser", firstName: "Lou", lastName: "Loser", email: "l@example.com", householdId: HL, removed: false, smsOptedOut: true, optedOut: true });
  await add("membership", "people", { id: KID, displayName: "Kid Loser", firstName: "Kid", lastName: "Loser", householdId: HL, removed: false });
  await add("membership", "people", { id: X, displayName: "Other", firstName: "Other", lastName: "Person", householdId: "h9", removed: false });
}

const link = async (userId: string, personId: string) => {
  const linkId = id("u");
  await db("membership").insertInto("userChurches").values({ id: linkId, userId, churchId: church, personId }).execute();
  return linkId;
};
const links = async () => (await db("membership").selectFrom("userChurches").selectAll().where("churchId", "=", church).execute() as Row[]).map((r) => `${r.userId}:${r.personId}`).sort();

before(() => {
  const file = join(home, "shared.sqlite");
  const shared = new DatabaseSync(file);
  const churchLayout = upgrade(shared);
  shared.close();
  const service = directory(file);
  installLocalDirectory((input: unknown) => service.execute(input));
  registerLocalWorker(async (input) => {
    if (failCommit && input.op === "commit") {
      await execute({ ...input, op: "rollback" });
      return { ok: false, church: input.church };
    }
    try {
      return await execute(input);
    } catch (e) {
      const error = e as { errcode?: number; message: string };
      if (process.env.DEBUG_MERGE) console.error(input.sql, error.message);
      return { ok: false, church: input.church, code: [1555, 2067].includes(error.errcode) ? "ER_DUP_ENTRY" : "SQLITE_ERROR" };
    }
  }, { sqliteDirectory: true, layout: churchLayout });
  mock.method(WebhookDispatcher, "emit", async (_churchId: string, event: string, payload: Row) => { emitted.push({ event, payload: { ...payload } }); });
});

after(() => {
  rmSync(home, { recursive: true, force: true });
  // The store keeps its maintenance timers and connections open.
  setImmediate(() => process.exit());
});

beforeEach(async () => {
  church = randomUUID().replaceAll("-", "").slice(0, 11);
  failCommit = false;
  emitted = [];
  await demoStore().provision(church);
  await inChurch(addPeople);
});

describe("person merge on a real church file", () => {
  it("knows every column that can hold a person", () => {
    const seeded = new Set([...MOVED.map(([m, t, c]) => `${m}.${t}.${c}`)]);
    const looksLikePerson = /person(?!al)|By$|ById$|authorId|memberId$|subjectId|assignedToId|AssignToId|associatedWithId/i;
    const unknown = layout.flatMap((t) => t.columns.map((c) => `${t.module}.${t.name}.${c.name}`))
      .filter((c) => looksLikePerson.test(c.split(".")[2]) && !seeded.has(c) && !NOT_MOVED[c]);
    assert.deepEqual(unknown, [], "decide what a person merge does with these columns");
  });

  it("moves every reference and leaves nothing on the removed person", async () => {
    await inChurch(async () => {
      const moved: [string, string, string, string][] = [];
      for (const [module, table, column, extra] of MOVED) moved.push([module, table, column, await add(module, table, { ...extra, [column]: L })]);
      const card = await add("doing", "tasks", { title: "card", data: JSON.stringify({ note: L, assignment: { personId: L, planId: "p" } }) });
      const action = await add("doing", "workflowStepActions", { stepId: "s", actionType: "assign", config: JSON.stringify({ assignedToType: "person", assignedToId: L, assignedToLabel: "Lou Loser" }) });
      const oldPickup = await add("membership", "householdPickupPeople", { householdId: HL, name: "Aunt", status: "authorized" });
      const registration = await add("content", "registrations", { eventId: "ev9", personId: X, householdId: HL });

      const result = await merge();
      assert.deepEqual(result, { id: W, removedId: L, sharedLogin: false });

      for (const [module, table, column, rowId] of moved) assert.equal((await byId(module, table, rowId))?.[column], W, `${table}.${column}`);
      assert.equal(JSON.parse((await byId("doing", "tasks", card)).data as string).assignment.personId, W);
      assert.deepEqual(JSON.parse((await byId("doing", "workflowStepActions", action)).config as string), { assignedToType: "person", assignedToId: W, assignedToLabel: "Wendy Winner" });
      assert.equal((await byId("membership", "householdPickupPeople", oldPickup)).householdId, HW);
      assert.equal((await byId("content", "registrations", registration)).householdId, HW);
      assert.equal((await byId("membership", "people", KID)).householdId, HW);

      const winner = await byId("membership", "people", W);
      const loser = await byId("membership", "people", L);
      assert.equal(!!loser.removed, true);
      assert.equal(loser.conversationId, null);
      assert.equal(!!winner.smsOptedOut, true);
      assert.equal(!!winner.optedOut, true);
      // The person row itself, the audit row, and free text (the "note" planted in the card).
      assert.deepEqual(await references(), ["doing.tasks.data", "membership.auditLogs.details", "membership.people.id"]);
    });
  });

  it("keeps the winner's row where only one is allowed", async () => {
    await inChurch(async () => {
      const pair = async (module: string, table: string, column: string, shared: Row, winner: Row, loser: Row) => {
        const kept = await add(module, table, { ...shared, ...winner, [column]: W });
        await add(module, table, { ...shared, ...loser, [column]: L });
        return { module, table, kept };
      };
      const pairs = [
        await pair("membership", "listMembers", "personId", { listId: "l1" }, {}, {}),
        await pair("membership", "customFieldValues", "entityId", { entityType: "person", fieldId: "f1", fieldKey: "k" }, { value: "winner" }, { value: "loser" }),
        await pair("membership", "visibilityPreferences", "personId", {}, { address: "members" }, { address: "everyone" }),
        await pair("membership", "groupJoinRequests", "personId", { groupId: "g1", status: "pending", requestDate: "2026-01-01 00:00:00" }, {}, {}),
        await pair("membership", "memberPermissions", "memberId", { contentType: "form", contentId: "FORMmanaged" }, { action: "view" }, { action: "admin" }),
        await pair("doing", "schedulingPreferences", "personId", {}, { maxPerMonth: 1 }, { maxPerMonth: 4 }),
        await pair("doing", "blockoutDates", "personId", {}, { startDate: "2026-01-01", endDate: "2026-01-02" }, { startDate: "2026-01-01 00:00:00", endDate: "2026-01-02 00:00:00" }),
        await pair("giving", "pledges", "personId", { campaignId: "c1" }, { amount: 10 }, { amount: 20 }),
        await pair("content", "eventRsvps", "personId", { eventId: "e1", occurrenceStart: "2026-02-01 10:00:00" }, { response: "yes" }, { response: "no" }),
        await pair("messaging", "messageReactions", "personId", { messageId: "m1", emoji: "+1", conversationId: "c" }, {}, {}),
        await pair("messaging", "notificationPreferences", "personId", {}, { allowPush: 0 }, { allowPush: 1 }),
        await pair("messaging", "notificationPreferenceOverrides", "personId", { categoryKey: "c", channel: "push" }, { optedIn: 0 }, { optedIn: 1 }),
        await pair("messaging", "notificationEntityMutes", "personId", { entityType: "group", entityId: "g" }, { level: "none" }, { level: "all" })
      ];
      const before = new Map<string, Row>();
      for (const p of pairs) before.set(p.kept, await byId(p.module, p.table, p.kept));
      await merge();
      for (const p of pairs) assert.deepEqual(await rows(p.module, p.table), [before.get(p.kept)], p.table);
    });
  });

  it("folds a shared group and a shared serving slot into one", async () => {
    await inChurch(async () => {
      const membership = await add("membership", "groupMembers", { groupId: "g1", personId: W, leader: false });
      await add("membership", "groupMembers", { groupId: "g1", personId: L, leader: true });
      const slot = await add("doing", "assignments", { positionId: "p1", personId: W, status: "Unconfirmed" });
      await add("doing", "assignments", { positionId: "p1", personId: L, status: "Accepted" });
      const declined = await add("doing", "assignments", { positionId: "p2", personId: W, status: "Declined" });
      await add("doing", "assignments", { positionId: "p2", personId: L, status: "Accepted" });
      await merge();

      const members = await rows("membership", "groupMembers");
      assert.deepEqual(members.map((m) => [m.id, m.personId, !!m.leader]), [[membership, W, true]]);
      assert.deepEqual((await rows("membership", "groupMemberHistory")).map((h) => [h.groupId, h.personId, h.action]), [["g1", W, "left"]]);
      const assignments = (await rows("doing", "assignments")).map((a) => [a.id, a.personId, a.status]).sort();
      assert.deepEqual(assignments, [[slot, W, "Accepted"], [declined, W, "Declined"]].sort());
      assert.deepEqual(emitted.filter((e) => e.event === "group.member.removed").map((e) => e.payload.groupId), ["g1"]);
    });
  });

  it("keeps note authors, dates and reactions, in one thread per type", async () => {
    await inChurch(async () => {
      const thread = (contentType: string, contentId: string, name: string) => add("messaging", "conversations", { contentType, contentId, title: name + " Notes", visibility: "hidden", dateCreated: "2025-01-01 00:00:00" });
      const note = (conversationId: string, personId: string, timeSent: string) => add("messaging", "messages", { conversationId, personId, displayName: "Author", content: "note", timeSent });
      const wThread = await thread("person", W, "Wendy Winner");
      const lThread = await thread("person", L, "Lou Loser");
      const lSecret = await thread("personConfidential", L, "Lou Loser");
      const wNote = await note(wThread, X, "2025-06-01 09:00:00");
      const lNote = await note(lThread, X, "2025-02-01 08:30:00");
      const secret = await note(lSecret, X, "2025-03-01 08:30:00");
      const reaction = await add("messaging", "messageReactions", { messageId: lNote, conversationId: lThread, personId: X, emoji: "+1" });
      await db("membership").updateTable("people").set({ conversationId: wThread }).where("id", "=", W).execute();
      await db("membership").updateTable("people").set({ conversationId: lThread }).where("id", "=", L).execute();
      const before = await byId("messaging", "messages", lNote);

      // The dialog can hand over the other person's conversation; the server decides instead.
      await merge({ person: { conversationId: lThread } });

      assert.equal((await byId("membership", "people", W)).conversationId, wThread);
      assert.deepEqual({ ...(await byId("messaging", "messages", lNote)) }, { ...before, conversationId: wThread });
      assert.equal((await byId("messaging", "messageReactions", reaction)).conversationId, wThread);
      assert.equal(await byId("messaging", "conversations", lThread), undefined);
      const merged = await byId("messaging", "conversations", wThread);
      assert.deepEqual([merged.firstPostId, merged.lastPostId, merged.postCount], [lNote, wNote, 2]);
      const confidential = await byId("messaging", "conversations", lSecret);
      assert.deepEqual([confidential.contentId, confidential.title], [W, "Wendy Winner Notes"]);
      assert.equal((await byId("messaging", "messages", secret)).conversationId, lSecret);
      const notes = await getMessagingModuleGateway().loadPersonNotes(church, W, ["person", "personConfidential"]);
      assert.deepEqual(notes.map((n) => n.messages.length), [2, 1]);
    });
  });

  it("leaves private messages with the removed person", async () => {
    await inChurch(async () => {
      const thread = await add("messaging", "conversations", { contentType: "privateMessage", contentId: L });
      const kept: [string, string, string][] = [
        ["conversations", "contentId", thread],
        ["privateMessages", "fromPersonId", await add("messaging", "privateMessages", { fromPersonId: L, toPersonId: X, conversationId: thread })],
        ["privateMessages", "toPersonId", await add("messaging", "privateMessages", { fromPersonId: X, toPersonId: L, notifyPersonId: L, conversationId: thread })],
        ["messages", "personId", await add("messaging", "messages", { conversationId: thread, personId: L, content: "secret" })],
        ["messageReactions", "personId", await add("messaging", "messageReactions", { messageId: "m9", conversationId: thread, personId: L, emoji: "+1" })],
        ["notifications", "personId", await add("messaging", "notifications", { personId: L, contentType: "privateMessage", contentId: "pm" })],
        ["notifications", "triggeredByPersonId", await add("messaging", "notifications", { personId: X, triggeredByPersonId: L, contentType: "privateMessage", contentId: "pm" })],
        ["deliveryLogs", "personId", await add("messaging", "deliveryLogs", { personId: L, contentType: "privateMessage", contentId: "pm", deliveryMethod: "push", success: 1 })]
      ];
      await merge();
      for (const [table, column, rowId] of kept) assert.equal((await byId("messaging", table, rowId))?.[column], L, `${table}.${column}`);
      const { Repos: MessagingRepos } = await import("../../modules/messaging/repositories/index.js");
      assert.deepEqual(await new MessagingRepos().privateMessage.loadByPersonId(church, W), []);
    });
  });

  it("gives the winner the loser's thread when only the loser has notes", async () => {
    await inChurch(async () => {
      const lThread = await add("messaging", "conversations", { contentType: "person", contentId: L, title: "Lou Loser Notes" });
      await add("messaging", "messages", { conversationId: lThread, personId: X, content: "n" });
      await merge();
      assert.equal((await byId("membership", "people", W)).conversationId, lThread);
    });
  });

  it("keeps notes the winner shows from a person removed by an earlier merge, but not a living person's", async () => {
    await inChurch(async () => {
      const stray = await add("messaging", "conversations", { contentType: "person", contentId: "REMOVEDpers", title: "Old" });
      const lThread = await add("messaging", "conversations", { contentType: "person", contentId: L, title: "Lou Loser Notes" });
      const other = await add("messaging", "conversations", { contentType: "person", contentId: X, title: "Other Notes" });
      for (const conversationId of [stray, lThread, other]) await add("messaging", "messages", { conversationId, personId: X, content: "n" });
      await db("membership").updateTable("people").set({ conversationId: stray }).where("id", "=", W).execute();
      await db("membership").updateTable("people").set({ conversationId: other }).where("id", "=", L).execute();
      await merge();
      assert.equal((await byId("membership", "people", W)).conversationId, stray);
      const threads = (await rows("messaging", "conversations")).map((c) => [c.id, c.contentId, c.postCount ?? null]).sort();
      assert.deepEqual(threads, [[stray, W, 2], [other, X, null]].sort());
    });
  });

  it("keeps both giving customers, also when a new one is saved later", async () => {
    await inChurch(async () => {
      await add("giving", "customers", { id: "cus_w", personId: W, provider: "stripe" });
      await add("giving", "customers", { id: "cus_l", personId: L, provider: "stripe", metadata: "{\"a\":1}" });
      await add("giving", "customers", { id: "pp_l", personId: L, provider: "paypal" });
      await add("giving", "subscriptions", { id: "sub_l", personId: L, customerId: "cus_l" });
      await merge();
      const repo = new CustomerRepo();
      assert.equal((await repo.loadByPersonAndProvider(church, W, "stripe")).id, "cus_w");
      assert.equal((await repo.loadByPersonAndProvider(church, W, "paypal")).id, "pp_l");
      assert.deepEqual((await repo.load(church, "cus_l")).metadata, { a: 1, guest: true });
      // Saving the second customer again must not replace the first.
      await repo.save({ id: "cus_l", churchId: church, personId: W, provider: "stripe" });
      assert.deepEqual((await repo.loadAll(church)).map((c) => c.id).sort(), ["cus_l", "cus_w", "pp_l"]);
      await repo.save({ id: "cus_new", churchId: church, personId: W, provider: "stripe" });
      assert.deepEqual((await repo.loadAll(church)).map((c) => c.id).sort(), ["cus_l", "cus_new", "pp_l"]);
      assert.equal((await byId("giving", "subscriptions", "sub_l")).personId, W);
    });
  });

  it("saves the chosen fields but not server-owned ones, and takes over a chosen photo", async () => {
    const move = mock.method(FileStorageHelper, "move", async () => undefined);
    await inChurch(async () => {
      await db("membership").updateTable("people").set({ photoUpdated: "2025-01-01 00:00:00" }).where("id", "=", L).execute();
      await merge({ person: { id: L, churchId: "someone", householdId: HL, name: { first: "Lou", last: "Winner" }, contactInfo: { email: "l@example.com" }, photo: `/${church}/membership/people/${L}.png?dt=1` } as never });
      const winner = await byId("membership", "people", W);
      assert.deepEqual([winner.displayName, winner.email, winner.householdId, winner.churchId], ["Lou Winner", "l@example.com", HW, church]);
      assert.ok(winner.photoUpdated);
      assert.deepEqual(move.mock.calls.map((c) => c.arguments), [[`/${church}/membership/people/${L}.png`, `/${church}/membership/people/${W}.png`]]);
    });
    move.mock.restore();
  });

  it("writes one audit row without contents, and tells webhook consumers", async () => {
    await inChurch(async () => {
      const gift = await add("giving", "donations", { personId: L, amount: 1234, status: "complete" });
      await add("membership", "notes", { contentType: "person", contentId: L, contents: "very private" });
      await add("attendance", "visits", { personId: L });
      await merge();
      const audit = await rows("membership", "auditLogs");
      assert.equal(audit.length, 1);
      assert.deepEqual([audit[0].action, audit[0].entityId, audit[0].userId], ["person_merged", W, "USERstaff01"]);
      assert.equal(/private|1234/.test(audit[0].details as string), false);
      assert.deepEqual(JSON.parse(audit[0].details as string).counts.giving, { moved: { donations: 1 }, dropped: {} });
      assert.deepEqual(emitted.map((e) => [e.event, e.payload.id]), [["person.updated", W], ["person.updated", KID], ["person.destroyed", L], ["donation.updated", gift]]);
      assert.equal(emitted[2].payload.email, "l@example.com");
      assert.equal(emitted[3].payload.personId, W);
    });
  });

  it("leaves a form permission the caller could not grant", async () => {
    await inChurch(async () => {
      const permission = await add("membership", "memberPermissions", { memberId: L, contentType: "form", contentId: "FORMsecret0", action: "admin" });
      await merge();
      assert.equal((await byId("membership", "memberPermissions", permission)).memberId, L);
    });
  });

  it("moves the login when only the loser has one", async () => {
    await inChurch(async () => {
      await link("USERl", L);
      assert.equal((await merge()).sharedLogin, false);
      assert.deepEqual(await links(), [`USERl:${W}`]);
    });
  });

  it("keeps two logins working and reports it", async () => {
    await inChurch(async () => {
      await link("USERw", W);
      await link("USERl", L);
      assert.equal((await merge()).sharedLogin, true);
      assert.deepEqual(await links(), [`USERl:${W}`, `USERw:${W}`]);
      const details = JSON.parse((await rows("membership", "auditLogs"))[0].details as string);
      assert.deepEqual(details.movedLogins, ["USERl"]);
    });
  });

  it("drops the second membership of one user and repoints its app connections", async () => {
    await inChurch(async () => {
      const kept = await link("USERb", W);
      const dropped = await link("USERb", L);
      await db("membership").insertInto("oAuthTokens").values({ id: id("t"), clientId: "c", userChurchId: dropped, accessToken: randomUUID(), refreshToken: randomUUID(), scopes: "s", expiresAt: "2027-01-01 00:00:00" }).execute();
      assert.equal((await merge()).sharedLogin, false);
      assert.deepEqual(await links(), [`USERb:${W}`]);
      const tokens = await db("membership").selectFrom("oAuthTokens").selectAll().where("userChurchId", "in", [kept, dropped]).execute();
      assert.deepEqual(tokens.map((t) => t.userChurchId), [kept]);
    });
  });

  it("rolls everything back when a step fails, and a rerun completes", async () => {
    await inChurch(async () => {
      await link("USERl", L);
      await add("giving", "donations", { personId: L, amount: 5 });
      await add("messaging", "messages", { personId: L, conversationId: "c" });
      const before = await references();
      const repos = new Repos();
      const failure = mock.method(repos.auditLog, "create", async () => { throw new Error("disk full"); });
      await assert.rejects(PersonMergeHelper.merge(repos, au(), { winnerId: W, loserId: L, managedFormIds: [] }), /disk full/);
      failure.mock.restore();
      assert.deepEqual(await references(), before);
      assert.deepEqual(await links(), [`USERl:${L}`]);
      assert.equal(!!(await byId("membership", "people", L)).removed, false);
      assert.deepEqual(emitted, []);
      await merge();
      assert.deepEqual(await references(), ["membership.auditLogs.details", "membership.people.id"]);
    });
  });

  it("puts the login back when the commit fails", async () => {
    await inChurch(async () => {
      await link("USERl", L);
      await link("USERb", W);
      await link("USERb", L);
      failCommit = true;
      await assert.rejects(merge());
      failCommit = false;
      assert.deepEqual(await links(), [`USERb:${L}`, `USERb:${W}`, `USERl:${L}`]);
      assert.equal(!!(await byId("membership", "people", L)).removed, false);
    });
  });

  it("refuses a person who was already removed", async () => {
    await inChurch(async () => {
      await merge();
      await assert.rejects(merge(), PersonMergeNotFound);
      assert.equal((await sql<{ n: number }>`select count(*) as n from auditLogs`.execute(db("membership"))).rows[0].n, 1);
    });
  });
});
