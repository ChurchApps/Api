import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type { LoginUserChurch } from "../../models/index.js";
import type { Repos } from "../../repositories/index.js";

const { MembershipStatusHelper } = await import("../MembershipStatusHelper.js");

const raw = JSON.stringify({
  custom: [
    { name: "Op Shop Volunteer", base: "Guest" },
    { name: "Deacon", base: "Member" },
    { name: "Pastor", base: "Staff" }
  ],
  hidden: ["Staff"]
});

describe("MembershipStatusHelper.parse", () => {
  it("reads the church's statuses and hidden built-ins", () => {
    const config = MembershipStatusHelper.parse(raw);
    assert.deepEqual(config.custom.map((c) => c.name), ["Op Shop Volunteer", "Deacon", "Pastor"]);
    assert.deepEqual(config.hidden, ["Staff"]);
  });

  it("returns empty lists for missing or malformed values", () => {
    for (const value of [undefined, null, "", "not json", "42", "[]", JSON.stringify({ custom: "x", hidden: 3 })]) {
      assert.deepEqual(MembershipStatusHelper.parse(value), { custom: [], hidden: [] });
    }
  });

  it("drops empty, duplicate, built-in, overlong and bad-base statuses", () => {
    const config = MembershipStatusHelper.parse({
      custom: [
        { name: "  ", base: "Guest" },
        { name: "Deacon", base: "Member" },
        { name: "deacon", base: "Staff" },
        { name: "member", base: "Guest" },
        { name: "x".repeat(31), base: "Guest" },
        { name: "Gone", base: "Deceased" },
        { name: "Odd", base: "Owner" },
        { name: "  Elder ", base: "Member" },
        null
      ]
    });
    assert.deepEqual(config.custom, [{ name: "Deacon", base: "Member" }, { name: "Elder", base: "Member" }]);
  });

  it("never hides Guest or Visitor and ignores names that are not built-ins", () => {
    const config = MembershipStatusHelper.parse({ hidden: ["Guest", "Visitor", "Staff", "Inactive", "Deacon", "Staff"] });
    assert.deepEqual(config.hidden, ["Staff", "Inactive"]);
  });

  it("keeps at most 30 statuses", () => {
    const custom = Array.from({ length: 40 }, (_v, i) => ({ name: "S" + i, base: "Guest" }));
    assert.equal(MembershipStatusHelper.parse({ custom }).custom.length, 30);
  });
});

describe("MembershipStatusHelper.resolve", () => {
  const config = MembershipStatusHelper.parse(raw);

  it("resolves a church status to the built-in it behaves like (case-insensitive)", () => {
    assert.equal(MembershipStatusHelper.resolve("Deacon", config), "Member");
    assert.equal(MembershipStatusHelper.resolve("deacon", config), "Member");
    assert.equal(MembershipStatusHelper.resolve("Op Shop Volunteer", config), "Guest");
  });

  it("leaves built-ins and unknown statuses alone, so unknown ones fail every member check", () => {
    assert.equal(MembershipStatusHelper.resolve("Staff", config), "Staff");
    assert.equal(MembershipStatusHelper.resolve("Mystery", config), "Mystery");
    assert.equal(MembershipStatusHelper.resolve("Deacon", undefined), "Deacon");
    assert.equal(MembershipStatusHelper.resolve(undefined, config), undefined);
  });
});

describe("MembershipStatusHelper.expand / directoryStatuses / options", () => {
  const config = MembershipStatusHelper.parse(raw);

  it("adds every church status whose base is in the list", () => {
    assert.deepEqual(MembershipStatusHelper.expand(MembershipStatusHelper.directoryStatuses("Members"), config), ["Member", "Staff", "Deacon", "Pastor"]);
    assert.deepEqual(MembershipStatusHelper.expand(MembershipStatusHelper.directoryStatuses("Staff"), config), ["Staff", "Pastor"]);
    assert.deepEqual(MembershipStatusHelper.expand(["Member"], undefined), ["Member"]);
  });

  it("never lets a status that behaves like Guest into any directory tier", () => {
    for (const tier of ["Staff", "Members", "Regular Attendees", "Everyone", "Unknown"]) {
      assert.equal(MembershipStatusHelper.expand(MembershipStatusHelper.directoryStatuses(tier), config).includes("Op Shop Volunteer"), false);
    }
  });

  it("lists built-ins then the church's statuses", () => {
    const values = MembershipStatusHelper.options(config).map((o) => o.value);
    assert.deepEqual(values, [
      "Visitor", "Guest", "Regular Attendee", "Member", "Staff", "Inactive", "Deceased", "Op Shop Volunteer", "Deacon", "Pastor"
    ]);
  });
});

describe("MembershipStatusHelper.applyBases", () => {
  function repos(rows: { churchId: string; keyName: string; value: string }[]) {
    return { setting: { loadMulipleChurches: mock.fn(async () => rows) } } as unknown as Repos;
  }

  it("stamps the base status for a church status and leaves built-ins alone", async () => {
    const ucs = [
      { church: { id: "c1", name: "Grace" }, person: { id: "p1", membershipStatus: "Deacon" } },
      { church: { id: "c2", name: "Hope" }, person: { id: "p2", membershipStatus: "Member" } }
    ] as LoginUserChurch[];
    const r = repos([{ churchId: "c1", keyName: "membershipStatuses", value: raw }]);
    await MembershipStatusHelper.applyBases(ucs, r);
    assert.equal(ucs[0].person.membershipStatusBase, "Member");
    assert.equal(ucs[0].person.membershipStatus, "Deacon");
    assert.equal(ucs[1].person.membershipStatusBase, undefined);
  });

  it("skips the settings read when everyone has a built-in status", async () => {
    const r = repos([]);
    await MembershipStatusHelper.applyBases([{ church: { id: "c1", name: "Grace" }, person: { id: "p1", membershipStatus: "Guest" } }], r);
    assert.equal((r.setting.loadMulipleChurches as unknown as ReturnType<typeof mock.fn>).mock.callCount(), 0);
  });
});
