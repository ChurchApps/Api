import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { detect, suggestBaseline, type LiveSchema, type MigrationFingerprints } from "../MigrationFingerprint";

const prints: MigrationFingerprints[string] = {
  "01_initial": { schemaChanges: 2, checks: [{ kind: "table", table: "plans", present: true }, { kind: "table", table: "planItemTimes", present: true }] },
  "02_data_only": { schemaChanges: 0, checks: [] },
  "03_widen": { schemaChanges: 1, checks: [{ kind: "columnType", table: "plans", column: "name", type: "varchar(255)", nullable: true }] },
  "04_position": { schemaChanges: 1, checks: [{ kind: "column", table: "planItemTimes", column: "positionId", present: true }] },
  "05_drop_old": { schemaChanges: 1, checks: [{ kind: "column", table: "plans", column: "legacy", present: false }] }
};
const names = Object.keys(prints);

const schema = (cols: Record<string, string>, tables = ["plans", "planItemTimes"]): LiveSchema => ({
  tables: new Set(tables),
  columns: new Map(Object.entries(cols).map(([k, t]) => [k, { type: t, nullable: true }])),
  indexes: new Set()
});

describe("detect + suggestBaseline", () => {
  it("prod's #1114 shape: everything applied except the missing column, which stays pending", () => {
    const live = schema({ "plans.name": "varchar(255)" });
    const found = detect(names, prints, live);
    assert.deepEqual(found.map((f) => f.state), ["applied", "unknown", "applied", "missing", "applied"]);
    assert.deepEqual(suggestBaseline(found), { names: ["01_initial", "02_data_only", "03_widen", "05_drop_old"] });
  });

  it("a fully migrated database baselines everything", () => {
    const live = schema({ "plans.name": "varchar(255)", "planItemTimes.positionId": "char(11)" });
    assert.deepEqual(suggestBaseline(detect(names, prints, live)).names, names);
  });

  it("trailing data-only migrations after the last detected one are left pending", () => {
    const p = { ...prints, "06_data": { schemaChanges: 0, checks: [] } };
    const live = schema({ "plans.name": "varchar(255)", "planItemTimes.positionId": "char(11)" });
    assert.ok(!(suggestBaseline(detect([...names, "06_data"], p, live)).names).includes("06_data"));
  });

  it("a half-applied migration blocks the baseline", () => {
    const p = { ...prints, "01_initial": prints["01_initial"] };
    const live = schema({ "plans.name": "varchar(255)" }, ["plans"]);
    const found = detect(names, p, live);
    assert.equal(found[0].state, "partial");
    assert.deepEqual(found[0].failing, ["table planItemTimes"]);
    assert.deepEqual(suggestBaseline(found), { names: [], blocked: "Partly applied: 01_initial" });
  });

  it("prod giving's shape: a partial migration listed for re-run stays pending instead of blocking", () => {
    const p: MigrationFingerprints[string] = {
      "01_initial": { schemaChanges: 1, checks: [{ kind: "table", table: "eventLogs", present: true }] },
      "02_unique": { schemaChanges: 2, checks: [{ kind: "index", table: "eventLogs", index: "idx_new", present: true }, { kind: "index", table: "eventLogs", index: "idx_old", present: false }] },
      "03_later": { schemaChanges: 1, checks: [{ kind: "table", table: "funds", present: true }] }
    };
    const live = schema({}, ["eventLogs", "funds"]);
    const found = detect(Object.keys(p), p, live);
    assert.equal(found[1].state, "partial");
    assert.equal(suggestBaseline(found).blocked, "Partly applied: 02_unique");
    assert.deepEqual(suggestBaseline(found, ["02_unique"]), { names: ["01_initial", "03_later"] });
    assert.equal(suggestBaseline(found, ["03_later"]).blocked, "Partly applied: 02_unique");
  });

  it("a column still at its old type counts as missing, not applied", () => {
    const live = schema({ "plans.name": "varchar(100)", "planItemTimes.positionId": "char(11)" });
    assert.equal(detect(names, prints, live)[2].state, "missing");
  });
});
