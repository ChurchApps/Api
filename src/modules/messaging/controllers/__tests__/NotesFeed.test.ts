import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";
import { assertObjectContains } from "../../../../__tests__/assertHelpers.js";

// Notes page feed (ChurchAppsSupport#1334): each section only returns notes the caller could already open.
mock.module("../../../../shared/infrastructure/index.js", { exports: { BaseController: class { constructor(_module?: string) {} } } });
mock.module("../../repositories/index.js", { exports: { Repos: class {} } });
mock.module("@churchapps/apihelper", { exports: { ArrayHelper: { getOne: mock.fn() }, EncryptionHelper: { decrypt: mock.fn() } } });
mock.module("../../helpers/DeliveryHelper.js", { exports: { DeliveryHelper: { sendConversationMessages: mock.fn() } } });
mock.module("../../../../shared/helpers/Permissions.js", { exports: { Permissions: { content: { edit: "contentEdit" }, tasks: { view: "tasksView" }, chat: { host: "chatHost" }, people: { edit: "peopleEdit", viewConfidentialNotes: "peopleViewConfidentialNotes" }, calendars: { admin: "calendarsAdmin" } } } });

const events: Record<string, { id: string; title: string; groupId: string; notesViewRole?: string }> = {
  e1: { id: "e1", title: "Staff Retreat", groupId: "g1", notesViewRole: "leaders" },
  e2: { id: "e2", title: "Youth Night", groupId: "g2" }
};
const tasks: Record<string, { id: string; title: string; workflowId: string; assignedToType: string; assignedToId: string }> = {
  t1: { id: "t1", title: "Follow up with Donald", workflowId: "w1", assignedToType: "person", assignedToId: "p1" },
  t2: { id: "t2", title: "Someone else's card", workflowId: "w1", assignedToType: "person", assignedToId: "p9" }
};
mock.module("../../../../shared/modules/ContentModuleGateway.js", { exports: { getContentModuleGateway: () => ({ loadEvent: async (_c: string, id: string) => events[id] ?? null }) } });
mock.module("../../../../shared/modules/DoingModuleGateway.js", { exports: { getDoingModuleGateway: () => ({ loadTask: async (_c: string, id: string) => tasks[id] ?? null }) } });
mock.module("../../../../shared/modules/MembershipModuleGateway.js", {
  exports: {
    getMembershipModuleGateway: () => ({
      // Like the real gateway, removed (deleted or merged-away) people are not returned.
      loadPeople: async (_c: string, ids: string[]) => ids.filter((id) => id !== "perRemoved").map((id) => ({ id, displayName: id === "per1" ? "Donald Clark" : "Someone" })),
      loadGroup: async (_c: string, id: string) => ({ id, name: id === "g1" ? "Adult Bible Class" : "Other" })
    })
  }
});

const { ConversationController } = await import("../ConversationController.js");

interface AuOpts { groupIds?: string[]; leaderGroupIds?: string[]; access?: string[] }
type FeedRow = ReturnType<typeof row>;
type FeedNote = FeedRow & { sourceName: string; parentId?: string };
type FeedResult = { status?: number; notes?: FeedNote[]; cursor?: string | null };

const au = (opts: AuOpts = {}) => ({
  id: "u1",
  churchId: "c1",
  personId: "p1",
  groupIds: opts.groupIds ?? [],
  leaderGroupIds: opts.leaderGroupIds ?? [],
  checkAccess: (perm: string) => (opts.access ?? []).includes(perm)
});

const row = (id: string, contentType: string, contentId: string, minutesAgo: number, content = "Note " + id) => ({
  messageId: id,
  conversationId: "cv-" + contentId,
  contentType,
  contentId,
  personId: "p2",
  displayName: "Demo User",
  timeSent: new Date(Date.UTC(2026, 9, 23, 12, 0) - minutesAgo * 60000),
  content
});

// Fake repo that honors the content type / id filters and the keyset cursor like the SQL does.
function feedRepo(allRows: FeedRow[]) {
  return mock.fn(async (_churchId: string, types: string[], ids: string[] | null, before: { timeSent: Date; id: string } | null, limit: number) => allRows
    .filter((r) => types.includes(r.contentType) && (!ids || ids.includes(r.contentId)))
    .filter((r) => !before || r.timeSent < before.timeSent || (r.timeSent.getTime() === before.timeSent.getTime() && r.messageId < before.id))
    .sort((a, b) => b.timeSent.getTime() - a.timeSent.getTime() || (a.messageId < b.messageId ? 1 : -1))
    .slice(0, limit));
}

async function feed(rows: FeedRow[], principal: ReturnType<typeof au>, query: Record<string, string>) {
  const controller = new ConversationController();
  const loadNotesFeed = feedRepo(rows);
  Object.assign(controller, {
    repos: { conversation: { loadNotesFeed } },
    actionWrapper: (_req: express.Request, _res: express.Response, action: (a: typeof principal) => unknown) => action(principal),
    json: (data: unknown, status: number) => ({ status, data })
  });
  const result = (await controller.notesFeed({ query } as express.Request<{}, {}, null>, {} as express.Response)) as FeedResult;
  return { result, loadNotesFeed };
}

const ROWS = [
  row("m1", "person", "per1", 1, "Visited Donald in the hospital"),
  row("m2", "personConfidential", "per1", 2, "Confidential counseling note"),
  row("m3", "groupNote", "g1", 3),
  row("m4", "groupNote", "g2", 4),
  row("m5", "eventNote", "e1", 5),
  row("m6", "eventNote", "e2", 6),
  row("m7", "workflowCard", "t1", 7),
  row("m8", "workflowCard", "t2", 8)
];

describe("GET /messaging/conversations/notes/feed", () => {
  it("rejects an unknown section", async () => {
    const { result } = await feed(ROWS, au({ access: ["peopleEdit"] }), { section: "everything" });
    assert.equal(result.status, 400);
  });

  it("people: hides confidential notes without viewConfidentialNotes and names the person", async () => {
    const { result } = await feed(ROWS, au({ access: ["peopleEdit"] }), { section: "people" });
    assert.deepEqual(result.notes.map((n) => n.messageId), ["m1"]);
    assertObjectContains(result.notes[0], { sourceName: "Donald Clark", contentId: "per1", displayName: "Demo User", content: "Visited Donald in the hospital" });
  });

  it("people: includes confidential notes for holders of viewConfidentialNotes", async () => {
    const { result } = await feed(ROWS, au({ access: ["peopleEdit", "peopleViewConfidentialNotes"] }), { section: "people" });
    assert.deepEqual(result.notes.map((n) => n.messageId), ["m1", "m2"]);
  });

  it("people: returns nothing without people access and never queries", async () => {
    const { result, loadNotesFeed } = await feed(ROWS, au(), { section: "people" });
    assert.deepEqual(result.notes, []);
    assert.equal(result.cursor, null);
    assert.equal(loadNotesFeed.mock.calls.every((c) => c.arguments[1].length === 0), true);
  });

  it("groups: only groups the caller leads, even for staff", async () => {
    const { result } = await feed(ROWS, au({ leaderGroupIds: ["g1"], access: ["peopleEdit", "contentEdit"] }), { section: "groups" });
    assert.deepEqual(result.notes.map((n) => n.messageId), ["m3"]);
    assert.equal(result.notes[0].sourceName, "Adult Bible Class");
    const staff = await feed(ROWS, au({ access: ["peopleEdit", "contentEdit"] }), { section: "groups" });
    assert.deepEqual(staff.result.notes, []);
  });

  it("events: follows each event's notesViewRole; calendar staff see all", async () => {
    const leader = await feed(ROWS, au({ leaderGroupIds: ["g1", "g2"] }), { section: "events" });
    assert.deepEqual(leader.result.notes.map((n) => n.messageId), ["m5"]);
    assertObjectContains(leader.result.notes[0], { sourceName: "Staff Retreat", parentId: "g1" });
    const staff = await feed(ROWS, au({ access: ["calendarsAdmin"] }), { section: "events" });
    assert.deepEqual(staff.result.notes.map((n) => n.messageId), ["m5", "m6"]);
  });

  it("workflows: only cards the caller can open", async () => {
    const mine = await feed(ROWS, au(), { section: "workflows" });
    assert.deepEqual(mine.result.notes.map((n) => n.messageId), ["m7"]);
    assertObjectContains(mine.result.notes[0], { sourceName: "Follow up with Donald", parentId: "w1" });
    const viewer = await feed(ROWS, au({ access: ["tasksView"] }), { section: "workflows" });
    assert.deepEqual(viewer.result.notes.map((n) => n.messageId), ["m7", "m8"]);
  });

  it("people: leaves out notes on removed (deleted or merged) people", async () => {
    // ChurchAppsSupport#1423: these showed as "(unknown)" and linked to a blank profile.
    const rows = [row("r1", "person", "perRemoved", 1, "Wonderful church"), ...ROWS];
    const { result } = await feed(rows, au({ access: ["peopleEdit"] }), { section: "people" });
    assert.deepEqual(result.notes.map((n) => n.messageId), ["m1"]);
  });

  it("pages newest first with a cursor and trims long notes", async () => {
    const many = Array.from({ length: 5 }, (_, i) => row("p" + i, "person", "per1", i, i === 0 ? "x".repeat(400) : "short"));
    const first = await feed(many, au({ access: ["peopleEdit"] }), { section: "people", limit: "2" });
    assert.deepEqual(first.result.notes.map((n) => n.messageId), ["p0", "p1"]);
    assert.ok(first.result.notes[0].content.length <= 301);
    assert.ok(first.result.cursor);
    const second = await feed(many, au({ access: ["peopleEdit"] }), { section: "people", limit: "2", before: first.result.cursor });
    assert.deepEqual(second.result.notes.map((n) => n.messageId), ["p2", "p3"]);
    const third = await feed(many, au({ access: ["peopleEdit"] }), { section: "people", limit: "2", before: second.result.cursor });
    assert.deepEqual(third.result.notes.map((n) => n.messageId), ["p4"]);
    assert.equal(third.result.cursor, null);
  });
});
