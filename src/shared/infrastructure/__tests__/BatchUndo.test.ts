// Verifies BatchUndoHelper: batch round-trip, conflict guard, op-marker safety,
// multi-touch grouping, and the groupMember onUndo hook.
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import { assertObjectContains } from "../../../__tests__/assertHelpers.js";

mock.module("@churchapps/apihelper", {
  exports: {
    CustomBaseController: class {},
    AuthenticatedUser: class {},
    UniqueIdHelper: { shortId: () => "gen" + Math.random().toString(36).slice(2, 8) }
  }
});

// In-memory Kysely stand-in operating on a shared table store.
type Row = Record<string, unknown>;
interface Cond { col: string; op: string; val: unknown }
interface FakeBuilder {
  selectAll: () => FakeBuilder;
  select: () => FakeBuilder;
  set: (o: Row) => FakeBuilder;
  values: (o: Row) => FakeBuilder;
  where: (col: string, o: string, val: unknown) => FakeBuilder;
  execute: () => Promise<Row[]>;
  executeTakeFirst: () => Promise<Row | undefined>;
}

let store: Record<string, Row[]> = {};
function match(row: Row, conds: Cond[]) {
  return conds.every((c) => {
    if (c.op === "=") return row[c.col] === c.val;
    if (c.op === "in") return (c.val as unknown[]).includes(row[c.col]);
    return true;
  });
}
function builder(table: string, op: string) {
  const conds: Cond[] = [];
  let payload: Row = null;
  const b: FakeBuilder = {
    selectAll: () => b,
    select: () => b,
    set: (o) => { payload = o; return b; },
    values: (o) => { payload = o; return b; },
    where: (col, o, val) => { conds.push({ col, op: o, val }); return b; },
    execute: async () => {
      const rows = store[table] || (store[table] = []);
      if (op === "select") return rows.filter((r) => match(r, conds)).map((r) => ({ ...r }));
      if (op === "delete") { store[table] = rows.filter((r) => !match(r, conds)); return []; }
      if (op === "update") { rows.forEach((r) => { if (match(r, conds)) Object.assign(r, payload); }); return []; }
      if (op === "insert") { rows.push({ ...payload }); return []; }
      return [];
    },
    executeTakeFirst: async () => {
      const rows = store[table] || [];
      const hit = rows.filter((r) => match(r, conds))[0];
      return hit ? { ...hit } : undefined;
    }
  };
  return b;
}
const fakeDb = {
  selectFrom: (t: string) => builder(t, "select"),
  deleteFrom: (t: string) => builder(t, "delete"),
  updateTable: (t: string) => builder(t, "update"),
  insertInto: (t: string) => builder(t, "insert")
};
mock.module("../KyselyPool.js", { exports: { KyselyPool: { getDb: () => fakeDb } } });

import type { AuditLogRepo, GroupMemberHistoryRepo, GroupMemberRepo, Repos as MembershipRepos } from "../../../modules/membership/repositories/index.js";
import type { AuditLog, GroupMember } from "../../../modules/membership/models/index.js";
const { BatchUndoHelper } = await import("../BatchUndoHelper.js");

interface ConflictCall { entityId: string; after: Date }
interface ExtraRepos {
  groupMemberHistory?: Pick<GroupMemberHistoryRepo, "log">;
  groupMember?: Pick<GroupMemberRepo, "save">;
}
type FakeAuditLogRepo = Pick<AuditLogRepo, "loadForBatch" | "hasLaterModification" | "create">;

function auditRow(over: AuditLog, i: number): AuditLog {
  return { module: "membership", category: over.entityType || "person", created: new Date(2026, 6, 4, 0, 0, i), ...over };
}

function repos(rows: AuditLog[], conflictFor: string[] = [], extra: ExtraRepos = {}) {
  const conflictCalls: ConflictCall[] = [];
  const auditLog: FakeAuditLogRepo = {
    loadForBatch: async () => rows,
    hasLaterModification: async (_c: string, _m: string, _e: string, entityId: string, after: Date) => {
      conflictCalls.push({ entityId, after });
      return conflictFor.includes(entityId);
    },
    create: async (log: AuditLog) => log
  };
  const r = { auditLog, ...extra, __conflictCalls: conflictCalls } as MembershipRepos & { __conflictCalls: ConflictCall[] };
  return r;
}

beforeEach(() => { store = {}; });

describe("BatchUndoHelper round-trip", () => {
  const rows = [
    auditRow({ entityType: "person", action: "person_saved", entityId: "p1", details: JSON.stringify({ op: "update", before: { id: "p1", churchId: "ch1", firstName: "Alice", removed: false }, after: { id: "p1", firstName: "Alicia" } }) }, 1),
    auditRow({ entityType: "person", action: "person_saved", entityId: "p2", details: JSON.stringify({ op: "create", before: null, after: { firstName: "Bob" } }) }, 2),
    auditRow({ entityType: "person", action: "person_deleted", entityId: "p3", details: JSON.stringify({ op: "delete", before: { id: "p3", churchId: "ch1", firstName: "Carol", removed: false }, after: null }) }, 3)
  ];

  it("restores table state to the pre-batch snapshot", async () => {
    // Post-batch state (as the batch left it).
    store.people = [
      { id: "p1", churchId: "ch1", firstName: "Alicia", removed: false },
      { id: "p2", churchId: "ch1", firstName: "Bob", removed: false },
      { id: "p3", churchId: "ch1", firstName: "Carol", removed: true }
    ];
    const result = await BatchUndoHelper.undo(repos(rows), "ch1", { id: "b1" }, "u1");

    assert.equal(result.restored, 3);
    assert.equal(result.skippedConflicts.length, 0);
    assert.equal(result.failed.length, 0);
    assert.equal(result.status, "undone");

    assert.equal(store.people.length, 2);
    assertObjectContains(store.people.find((p) => p.id === "p1"), { firstName: "Alice", removed: false });
    assertObjectContains(store.people.find((p) => p.id === "p3"), { firstName: "Carol", removed: false });
    assert.equal(store.people.find((p) => p.id === "p2"), undefined);
  });

  it("skips + reports a row whose entity was modified after the batch", async () => {
    store.people = [
      { id: "p1", churchId: "ch1", firstName: "Alicia", removed: false },
      { id: "p2", churchId: "ch1", firstName: "Bob", removed: false },
      { id: "p3", churchId: "ch1", firstName: "Carol", removed: true }
    ];
    const result = await BatchUndoHelper.undo(repos(rows, ["p3"]), "ch1", { id: "b1" }, "u1");

    assert.equal(result.restored, 2);
    assert.deepEqual(result.skippedConflicts, [{ entityType: "person", entityId: "p3" }]);
    assert.equal(result.status, "partial");
    assertObjectContains(store.people.find((p) => p.id === "p3"), { removed: true });
  });
});

describe("BatchUndoHelper redacted values", () => {
  it("keeps the current value instead of writing the placeholder back", async () => {
    store.settings = [{ id: "s1", churchId: "ch1", keyName: "syncToken", value: "live", public: 1 }];
    const rows = [auditRow({ entityType: "setting", action: "setting_saved", entityId: "s1", details: JSON.stringify({ op: "update", before: { id: "s1", churchId: "ch1", keyName: "syncToken", value: "[redacted]", public: 0 } }) }, 1)];
    await BatchUndoHelper.undo(repos(rows), "ch1", { id: "b1" }, "u1");
    assertObjectContains(store.settings[0], { value: "live", public: 0 });
  });
});

describe("BatchUndoHelper op-marker safety", () => {
  it("fails (never deletes) a _saved row with no before-image and no op marker", async () => {
    store.people = [{ id: "p1", churchId: "ch1", firstName: "Alicia", removed: false }];
    const rows = [auditRow({ entityType: "person", action: "person_saved", entityId: "p1", details: JSON.stringify({ before: null, after: { firstName: "Alicia" } }) }, 1)];
    const result = await BatchUndoHelper.undo(repos(rows), "ch1", { id: "b1" }, "u1");

    assert.equal(result.restored, 0);
    assert.deepEqual(result.failed, [{ entityType: "person", entityId: "p1", reason: "no before-image" }]);
    assert.equal(result.status, "partial");
    assert.equal(store.people.length, 1);
  });
});

describe("BatchUndoHelper multi-touch entities", () => {
  it("restores an entity updated twice to its original state with no spurious conflict", async () => {
    store.people = [{ id: "p1", churchId: "ch1", firstName: "Carl", removed: false }];
    const rows = [
      auditRow({ entityType: "person", action: "person_saved", entityId: "p1", details: JSON.stringify({ op: "update", before: { id: "p1", churchId: "ch1", firstName: "Alice", removed: false }, after: { firstName: "Bob" } }) }, 1),
      auditRow({ entityType: "person", action: "person_saved", entityId: "p1", details: JSON.stringify({ op: "update", before: { id: "p1", churchId: "ch1", firstName: "Bob", removed: false }, after: { firstName: "Carl" } }) }, 2)
    ];
    const r = repos(rows);
    const result = await BatchUndoHelper.undo(r, "ch1", { id: "b1" }, "u1");

    assert.equal(result.restored, 1);
    assert.equal(result.skippedConflicts.length, 0);
    assert.equal(result.status, "undone");
    assert.equal(store.people.length, 1);
    assertObjectContains(store.people[0], { firstName: "Alice" });
    // conflict guard runs once per entity, against the LATEST touch's created time.
    assert.equal(r.__conflictCalls.length, 1);
    assert.deepEqual(r.__conflictCalls[0].after, rows[1].created);
  });

  it("deletes an entity created then updated in the same batch", async () => {
    store.people = [{ id: "p1", churchId: "ch1", firstName: "Bobby", removed: false }];
    const rows = [
      auditRow({ entityType: "person", action: "person_saved", entityId: "p1", details: JSON.stringify({ op: "create", before: null, after: { firstName: "Bob" } }) }, 1),
      auditRow({ entityType: "person", action: "person_saved", entityId: "p1", details: JSON.stringify({ op: "update", before: { id: "p1", churchId: "ch1", firstName: "Bob", removed: false }, after: { firstName: "Bobby" } }) }, 2)
    ];
    const result = await BatchUndoHelper.undo(repos(rows), "ch1", { id: "b1" }, "u1");

    assert.equal(result.restored, 1);
    assert.equal(result.status, "undone");
    assert.equal(store.people.length, 0);
  });

  it("restores via insert an entity updated then hard-deleted in the same batch", async () => {
    store.people = [];
    const rows = [
      auditRow({ entityType: "person", action: "person_saved", entityId: "p1", details: JSON.stringify({ op: "update", before: { id: "p1", churchId: "ch1", firstName: "Alice", removed: false }, after: { firstName: "Bob" } }) }, 1),
      auditRow({ entityType: "person", action: "person_deleted", entityId: "p1", details: JSON.stringify({ op: "delete", before: { id: "p1", churchId: "ch1", firstName: "Bob", removed: false }, after: null }) }, 2)
    ];
    const result = await BatchUndoHelper.undo(repos(rows), "ch1", { id: "b1" }, "u1");

    assert.equal(result.restored, 1);
    assert.equal(result.status, "undone");
    assert.equal(store.people.length, 1);
    assertObjectContains(store.people[0], { id: "p1", firstName: "Alice", removed: false });
  });
});

describe("BatchUndoHelper groupMember onUndo hook", () => {
  it("writes groupMemberHistory 'left' when undoing an add", async () => {
    const history: { g: string; p: string; a: string }[] = [];
    const r = repos(
      [auditRow({ entityType: "groupMember", action: "groupMember_saved", entityId: "per1", details: JSON.stringify({ op: "create", before: null, after: { groupId: "grp1" } }) }, 1)],
      [],
      { groupMemberHistory: { log: async (_c: string, g: string, p: string, a: string) => { history.push({ g, p, a }); } }, groupMember: { save: async () => ({}) } }
    );
    const result = await BatchUndoHelper.undo(r, "ch1", { id: "b1" }, "u1");
    assert.equal(result.restored, 1);
    assert.deepEqual(history, [{ g: "grp1", p: "per1", a: "left" }]);
  });

  it("re-adds the member + writes 'joined' when undoing a remove", async () => {
    const history: { g: string; p: string; a: string }[] = [];
    const saved: GroupMember[] = [];
    const r = repos(
      [auditRow({ entityType: "groupMember", action: "groupMember_deleted", entityId: "per1", details: JSON.stringify({ op: "delete", before: null, after: { groupId: "grp1" } }) }, 1)],
      [],
      { groupMemberHistory: { log: async (_c: string, g: string, p: string, a: string) => { history.push({ g, p, a }); } }, groupMember: { save: async (m: GroupMember) => { saved.push(m); return m; } } }
    );
    const result = await BatchUndoHelper.undo(r, "ch1", { id: "b1" }, "u1");
    assert.equal(result.restored, 1);
    assert.deepEqual(saved, [{ churchId: "ch1", groupId: "grp1", personId: "per1", leader: false }]);
    assert.deepEqual(history, [{ g: "grp1", p: "per1", a: "joined" }]);
  });
});
