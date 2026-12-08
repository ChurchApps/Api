/** Tests plan template capture/apply using in-memory repo fakes. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PlanTemplateHelper } from "../PlanTemplateHelper.js";
import type { PlanTemplateData } from "../PlanTemplateHelper.js";
import type { Assignment, Plan, PlanItem, PlanItemTime, Position } from "../../models/index.js";
import type { Repos } from "../../repositories/Repos.js";

// In-memory fakes return partial rows, so each repo method may resolve to a partial of what the real one returns.
type Loose<R> = R extends (infer E)[] ? Partial<E>[] : R extends object ? Partial<R> : R;
type FakeRepo<T> = { [K in keyof T]?: T[K] extends (...args: infer A) => Promise<infer R> ? (...args: A) => Promise<Loose<R>> : T[K] };
type FakeRepos = { [K in keyof Repos]?: FakeRepo<Repos[K]> };
interface Store { planItems: PlanItem[]; positions: Position[]; planItemTimes: PlanItemTime[]; assignments: Assignment[]; plans: Plan[] }
type TestRepos = Repos & { _store: Store };

function makeRepos(): TestRepos {
  const planItems: PlanItem[] = [];
  const positions: Position[] = [];
  const planItemTimes: PlanItemTime[] = [];
  const assignments: Assignment[] = [];
  const plans: Plan[] = [];
  let seq = 0;
  const nextId = () => "new" + ++seq;
  const removeWhere = <T>(arr: T[], pred: (r: T) => boolean) => {
    for (let i = arr.length - 1; i >= 0; i--) if (pred(arr[i])) arr.splice(i, 1);
  };
  const repos: FakeRepos & { _store: Store } = {
    _store: { planItems, positions, planItemTimes, assignments, plans },
    plan: {
      load: async (c: string, id: string) => plans.find((p) => p.churchId === c && p.id === id) || null,
      updateNotes: async (c: string, id: string, notes: string) => { const p = plans.find((x) => x.churchId === c && x.id === id); if (p) p.notes = notes; }
    },
    planItem: {
      loadForPlan: async (c: string, planId: string) => planItems.filter((i) => i.churchId === c && i.planId === planId).sort((a, b) => (a.sort || 0) - (b.sort || 0)),
      save: async (m: PlanItem) => { if (!m.id) m.id = nextId(); planItems.push(m); return m; },
      deleteByPlanId: async (c: string, planId: string) => removeWhere(planItems, (i) => i.churchId === c && i.planId === planId)
    },
    planItemTime: {
      deleteByPlanId: async (c: string, planId: string) => {
        const ids = planItems.filter((i) => i.churchId === c && i.planId === planId).map((i) => i.id);
        removeWhere(planItemTimes, (t) => ids.includes(t.planItemId));
      }
    },
    position: {
      loadByPlanId: async (c: string, planId: string) => positions.filter((p) => p.churchId === c && p.planId === planId),
      save: async (m: Position) => { if (!m.id) m.id = nextId(); positions.push(m); return m; },
      deleteByPlanId: async (c: string, planId: string) => removeWhere(positions, (p) => p.churchId === c && p.planId === planId)
    },
    assignment: {
      deleteByPlanId: async (c: string, planId: string) => {
        const posIds = positions.filter((p) => p.churchId === c && p.planId === planId).map((p) => p.id);
        removeWhere(assignments, (a) => posIds.includes(a.positionId));
      }
    }
  };
  return repos as TestRepos;
}

function seedSourcePlan(repos: TestRepos) {
  const c = "ch1";
  repos._store.plans.push({ churchId: c, id: "src", notes: "Welcome friends" });
  // two-level tree: H1 -> (I1, I2), H2 -> (I3)
  repos._store.planItems.push(
    { churchId: c, id: "H1", planId: "src", parentId: null, sort: 1, itemType: "header", label: "Worship", seconds: 0 },
    { churchId: c, id: "I1", planId: "src", parentId: "H1", sort: 1, itemType: "song", label: "Song A", seconds: 300 },
    { churchId: c, id: "I2", planId: "src", parentId: "H1", sort: 2, itemType: "song", label: "Song B", seconds: 240 },
    { churchId: c, id: "H2", planId: "src", parentId: null, sort: 2, itemType: "header", label: "Message", seconds: 0 },
    { churchId: c, id: "I3", planId: "src", parentId: "H2", sort: 1, itemType: "note", label: "Sermon", seconds: 1800 }
  );
  repos._store.positions.push(
    { churchId: c, id: "P1", planId: "src", categoryName: "Band", name: "Vocals", count: 3 },
    { churchId: c, id: "P2", planId: "src", categoryName: "Tech", name: "Sound", count: 1 }
  );
}

describe("PlanTemplateHelper", () => {
  it("captures a plan's notes, order tree and positions into a snapshot", async () => {
    const repos = makeRepos();
    seedSourcePlan(repos);

    const data = await PlanTemplateHelper.captureFromPlan(repos, "ch1", "src");

    assert.equal(data.notes, "Welcome friends");
    assert.equal(data.items.length, 5);
    assert.equal(data.positions.length, 2);
    const song = data.items!.find((i) => i.label === "Song A");
    assert.equal(song.seconds, 300);
    assert.equal(song.parentId, "H1"); // source-local key preserved in the snapshot
    assert.equal(data.positions!.find((p) => p.name === "Vocals").count, 3);
  });

  it("applies a snapshot to an empty plan, remapping parentId to new ids", async () => {
    const repos = makeRepos();
    seedSourcePlan(repos);
    repos._store.plans.push({ churchId: "ch1", id: "dst" });

    const data = await PlanTemplateHelper.captureFromPlan(repos, "ch1", "src");
    await PlanTemplateHelper.applyToPlan(repos, "ch1", "dst", data, { serviceOrder: true, positions: true });

    const dstItems = await repos.planItem.loadForPlan("ch1", "dst");
    assert.equal(dstItems.length, 5);

    const headers = dstItems.filter((i) => !i.parentId);
    assert.deepEqual(headers.map((h) => h.label).sort(), ["Message", "Worship"]);

    const worship = dstItems.find((i) => i.label === "Worship");
    const children = dstItems.filter((i) => i.parentId === worship.id);
    assert.deepEqual(children.map((c) => c.label).sort(), ["Song A", "Song B"]);
    // remapped to a NEW id, never the source header id
    assert.notEqual(worship.id, "H1");
    assert.equal(children.every((c) => c.parentId !== "H1"), true);

    const songA = dstItems.find((i) => i.label === "Song A");
    assert.equal(songA.seconds, 300);
    assert.equal(songA.sort, 1);

    const dstPositions = await repos.position.loadByPlanId("ch1", "dst");
    assert.equal(dstPositions.find((p) => p.name === "Vocals").count, 3);
  });

  it("replaces existing order of service when applying (does not append)", async () => {
    const repos = makeRepos();
    seedSourcePlan(repos);
    repos._store.plans.push({ churchId: "ch1", id: "dst" });
    repos._store.planItems.push({ churchId: "ch1", id: "OLD", planId: "dst", parentId: null, sort: 1, label: "Stale" });

    const data = await PlanTemplateHelper.captureFromPlan(repos, "ch1", "src");
    await PlanTemplateHelper.applyToPlan(repos, "ch1", "dst", data, { serviceOrder: true, positions: false });

    const dstItems = await repos.planItem.loadForPlan("ch1", "dst");
    assert.equal(dstItems.some((i) => i.label === "Stale"), false);
    assert.equal(dstItems.length, 5);
  });

  it("leaves positions untouched when positions is false", async () => {
    const repos = makeRepos();
    seedSourcePlan(repos);
    repos._store.plans.push({ churchId: "ch1", id: "dst" });
    repos._store.positions.push({ churchId: "ch1", id: "KEEP", planId: "dst", name: "Existing", count: 9 });

    const data = await PlanTemplateHelper.captureFromPlan(repos, "ch1", "src");
    await PlanTemplateHelper.applyToPlan(repos, "ch1", "dst", data, { serviceOrder: true, positions: false });

    const dstPositions = await repos.position.loadByPlanId("ch1", "dst");
    assert.equal(dstPositions.length, 1);
    assert.equal(dstPositions[0].name, "Existing");
  });
  it("copies a grandchild whose parent is listed after it", async () => {
    const repos = makeRepos();
    repos._store.plans.push({ churchId: "ch1", id: "dst" });
    const data: PlanTemplateData = {
      items: [
        { id: "A1", parentId: "S1", sort: 1, label: "Action" },
        { id: "H1", parentId: null, sort: 1, label: "Header" },
        { id: "S1", parentId: "H1", sort: 1, label: "Section" }
      ],
      positions: []
    };
    await PlanTemplateHelper.applyToPlan(repos, "ch1", "dst", data, { serviceOrder: true, positions: false });
    const dstItems = await repos.planItem.loadForPlan("ch1", "dst");
    const section = dstItems.find((i) => i.label === "Section");
    const action = dstItems.find((i) => i.label === "Action");
    assert.notEqual(action, undefined);
    assert.equal(action.parentId, section.id);
  });

  // Issue #1183: template notes were captured but never applied.
  it("applies the template's notes to the plan", async () => {
    const repos = makeRepos();
    repos._store.plans.push({ churchId: "ch1", id: "dst", notes: "" });
    await PlanTemplateHelper.applyToPlan(repos, "ch1", "dst", { notes: "Welcome friends", items: [], positions: [] }, { serviceOrder: false, positions: false });
    assert.equal((await repos.plan.load("ch1", "dst")).notes, "Welcome friends");
  });

  it("keeps the plan's notes when the template has none", async () => {
    const repos = makeRepos();
    repos._store.plans.push({ churchId: "ch1", id: "dst", notes: "Keep me" });
    await PlanTemplateHelper.applyToPlan(repos, "ch1", "dst", { notes: "", items: [], positions: [] }, { serviceOrder: false, positions: false });
    assert.equal((await repos.plan.load("ch1", "dst")).notes, "Keep me");
  });
});
