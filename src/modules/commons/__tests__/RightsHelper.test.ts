import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { assertObjectContains } from "../../../__tests__/assertHelpers.js";
import type { RightsMatrix } from "../models/index.js";
import { RightsHelper, USES } from "../helpers/RightsHelper.js";

const CREDIT = "Credit the writer and link the license";
const NOT_MONETIZED = "Not monetized: no ads, paid downloads, or ticketed streams";
const NON_COMMERCIAL = "Non-commercial use only";
const SA_ARRANGE = "Share alike: release your arrangement or translation under the same license";
const SA_RECORD = "Share alike: a recording carries the same license";
const NO_DERIVATIVES = "No derivatives: no arrangements, translations, or transposed charts may be distributed";

const allowed = (m: RightsMatrix) => Object.fromEntries(USES.map((u) => [u, m[u].allowed]));
const conditions = (m: RightsMatrix) => Object.fromEntries(USES.map((u) => [u, m[u].conditions]));

describe("RightsHelper.matrixForLicense — one row of the contract table each", () => {
  it("PD and CC0 allow everything unconditionally", () => {
    for (const id of ["PD", "CC0", "pd"]) {
      const m = RightsHelper.matrixForLicense(id);
      assert.deepEqual(allowed(m), { project: true, print: true, stream: true, arrange: true, record: true });
      assert.deepEqual(conditions(m), { project: [], print: [], stream: [], arrange: [], record: [] });
    }
  });

  it("WC allows everything; stream and record must not be monetized", () => {
    const m = RightsHelper.matrixForLicense("WC");
    assert.deepEqual(allowed(m), { project: true, print: true, stream: true, arrange: true, record: true });
    assert.deepEqual(conditions(m), { project: [], print: [], stream: [NOT_MONETIZED], arrange: [], record: [NOT_MONETIZED] });
  });

  it("CC-BY asks for credit on every use", () => {
    const m = RightsHelper.matrixForLicense("CC-BY");
    assert.deepEqual(allowed(m), { project: true, print: true, stream: true, arrange: true, record: true });
    assert.deepEqual(conditions(m), { project: [CREDIT], print: [CREDIT], stream: [CREDIT], arrange: [CREDIT], record: [CREDIT] });
  });

  it("-SA adds share-alike to arrange and record", () => {
    const m = RightsHelper.matrixForLicense("CC-BY-SA");
    assert.deepEqual(allowed(m), { project: true, print: true, stream: true, arrange: true, record: true });
    assert.deepEqual(conditions(m), { project: [CREDIT], print: [CREDIT], stream: [CREDIT], arrange: [CREDIT, SA_ARRANGE], record: [CREDIT, SA_RECORD] });
  });

  it("-NC adds non-commercial to every use", () => {
    const m = RightsHelper.matrixForLicense("CC-BY-NC");
    assert.deepEqual(allowed(m), { project: true, print: true, stream: true, arrange: true, record: true });
    for (const u of USES) assert.deepEqual(m[u].conditions, [CREDIT, NON_COMMERCIAL]);
  });

  it("-NC-SA stacks both", () => {
    const m = RightsHelper.matrixForLicense("CC-BY-NC-SA");
    assert.deepEqual(conditions(m), {
      project: [CREDIT, NON_COMMERCIAL],
      print: [CREDIT, NON_COMMERCIAL],
      stream: [CREDIT, NON_COMMERCIAL],
      arrange: [CREDIT, NON_COMMERCIAL, SA_ARRANGE],
      record: [CREDIT, NON_COMMERCIAL, SA_RECORD]
    });
  });

  it("-ND forbids arrange, keeps record", () => {
    for (const id of ["CC-BY-ND", "CC-BY-NC-ND"]) {
      const m = RightsHelper.matrixForLicense(id);
      assert.deepEqual(allowed(m), { project: true, print: true, stream: true, arrange: false, record: true });
      assert.deepEqual(m.arrange.conditions, [NO_DERIVATIVES]);
      assert.equal(m.project.conditions[0], CREDIT);
      assert.equal(m.record.conditions.includes(NON_COMMERCIAL), id.includes("-NC"));
    }
  });

  it("an unknown id allows nothing", () => {
    for (const id of ["", "ASCAP", "CCLI"]) {
      const m = RightsHelper.matrixForLicense(id);
      assert.deepEqual(allowed(m), { project: false, print: false, stream: false, arrange: false, record: false });
      assert.deepEqual(m.print.conditions, ["License not recognised"]);
    }
  });
});

describe("RightsHelper.matrixForLicense — custom writer grants", () => {
  it("larry-holder allows every use for non-profit church use; arrangements stay internal", () => {
    const m = RightsHelper.matrixForLicense("larry-holder");
    assert.deepEqual(allowed(m), { project: true, print: true, stream: true, arrange: true, record: true });
    const base = ["Credit the writer and keep the original notices", "Non-profit use only"];
    assert.deepEqual(m.print.conditions, base);
    assert.deepEqual(m.arrange.conditions, [...base, "Internal arrangements only. Do not change lyrics or melody. Translation needs the writer."]);
    assert.equal(RightsHelper.matrixForLicense("LARRY-HOLDER").print.allowed, false);
  });
});

describe("RightsHelper.composeMatrix", () => {
  it("a use is allowed only when every layer allows it; conditions are the deduped union", () => {
    const m = RightsHelper.composeMatrix([{ license: "PD" }, { license: "CC-BY-ND" }, null, { license: "CC-BY-SA" }]);
    assert.deepEqual(m.arrange, { allowed: false, conditions: [NO_DERIVATIVES, CREDIT, SA_ARRANGE] });
    assert.deepEqual(m.print, { allowed: true, conditions: [CREDIT] });
    assert.deepEqual(m.record, { allowed: true, conditions: [CREDIT, SA_RECORD] });
  });

  it("falls back to the asset license when no layer is recorded, and to a closed matrix when there is neither", () => {
    assert.deepEqual(RightsHelper.composeMatrix([null, null], "WC").stream.conditions, [NOT_MONETIZED]);
    assert.equal(RightsHelper.composeMatrix([], "WC").project.allowed, true);
    assertObjectContains(RightsHelper.composeMatrix([]), { project: { allowed: false, conditions: ["No rights recorded"] } });
  });
});

describe("RightsHelper.ccliReport", () => {
  it("is false for every PD / CC0 / WC / CC-BY* package, true for anything else or nothing", () => {
    assert.equal(RightsHelper.ccliReport([{ license: "PD" }, { license: "CC-BY-NC-SA" }, null]), false);
    assert.equal(RightsHelper.ccliReport([{ license: "CC0" }, { license: "WC" }]), false);
    assert.equal(RightsHelper.ccliReport([{ license: "PD" }, { license: "ASCAP" }]), true);
    assert.equal(RightsHelper.ccliReport([], "CC-BY"), false);
    assert.equal(RightsHelper.ccliReport([], "larry-holder"), false);
    assert.equal(RightsHelper.ccliReport([], "Unknown"), true);
    assert.equal(RightsHelper.ccliReport([]), true);
  });
});

describe("RightsHelper.allowsDerivatives / acceptsProposals", () => {
  it("refuses derivatives when any license is CC ND or a writer-held grant, like the site", () => {
    assert.equal(RightsHelper.allowsDerivatives(["PD", "CC-BY-SA", "WC", undefined, null]), true);
    assert.equal(RightsHelper.allowsDerivatives(["larry-holder"]), false);
    assert.equal(RightsHelper.allowsDerivatives(["PD", "CC-BY-ND"]), false);
    assert.equal(RightsHelper.allowsDerivatives(["cc-by-nc-nd"]), false);
    assert.equal(RightsHelper.allowsDerivatives([]), true);
  });

  it("closes public proposals only for a grant with communityEdits false", () => {
    assert.equal(RightsHelper.acceptsProposals("larry-holder"), false);
    assert.equal(RightsHelper.acceptsProposals("CC-BY-ND"), true);
    assert.equal(RightsHelper.acceptsProposals("WC"), true);
    assert.equal(RightsHelper.acceptsProposals(undefined), true);
  });
});

describe("RightsHelper.notice", () => {
  it("prints the one-line notice per license", () => {
    assert.equal(RightsHelper.notice("PD"), "Public domain. Free for every use, including commercial.");
    assert.ok(RightsHelper.notice("WC", "1.0").includes("WorshipCommons License 1.0"));
    assert.equal(RightsHelper.notice("CC-BY-SA", "4.0"), "Creative Commons BY SA 4.0: credit the writer and link the license.");
    assert.equal(RightsHelper.notice("larry-holder"), "Custom — Larry Holder Music. Non-profit church use; keep the original credits. Full terms: https://larryholdermusic.org/copyright.html");
    assert.equal(RightsHelper.notice("???"), "License not recognised.");
  });
});
