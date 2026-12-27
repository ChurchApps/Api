import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Person } from "../../models/index.js";

const { HouseholdOrderHelper } = await import("../HouseholdOrderHelper.js");

const person = (id: string, householdRole: string, birthDate?: string | Date, householdId: string | undefined = "h1") =>
  ({ id, name: { display: id }, householdId, householdRole, birthDate }) as Person;
const orders = (people: Person[]) => Object.fromEntries(people.map((p) => [p.id, p.householdOrder]));

describe("HouseholdOrderHelper.stamp", () => {
  it("numbers the head, the spouse, then children oldest first", () => {
    const people = [person("Anna", "Child", "2016-02-01"), person("Caleb", "Child", "2012-02-01"), person("John", "Head", "1980-01-01"), person("Luke", "Child", "2009-02-01"), person("Mary", "Spouse", "1979-01-01")];
    assert.deepEqual(orders(HouseholdOrderHelper.stamp(people)), { John: 0, Mary: 1, Luke: 2, Caleb: 3, Anna: 4 });
  });

  it("puts children without a birth date after the others, by name", () => {
    const people = [person("Zoe", "Child"), person("Beth", "Child"), person("Luke", "Child", "2009-02-01"), person("Adam", "Child", "not a date")];
    assert.deepEqual(orders(HouseholdOrderHelper.stamp(people)), { Luke: 0, Adam: 1, Beth: 2, Zoe: 3 });
  });

  it("goes by role before age", () => {
    const people = [person("Grandpa", "Other", "1940-01-01"), person("Luke", "Child", "2009-02-01"), person("John", "Head", "1980-01-01")];
    assert.deepEqual(orders(HouseholdOrderHelper.stamp(people)), { John: 0, Luke: 1, Grandpa: 2 });
  });

  it("numbers each household separately and leaves people without one alone", () => {
    const solo = { ...person("Solo", "Head"), householdId: undefined };
    const people = HouseholdOrderHelper.stamp([person("John", "Head"), person("Donald", "Head", undefined, "h2"), solo]);
    assert.equal(people[0].householdOrder, 0);
    assert.equal(people[1].householdOrder, 0);
    assert.equal("householdOrder" in people[2], false);
  });

  it("reads birth dates from the sources and does not count someone the viewer is not shown", () => {
    const sources = [person("Hidden", "Child", "2001-01-01"), person("Anna", "Child", "2016-02-01"), person("Luke", "Child", "2009-02-01")];
    const people = HouseholdOrderHelper.stamp([person("Anna", "Child"), person("Luke", "Child")], sources);
    assert.deepEqual(orders(people), { Luke: 0, Anna: 1 });
    assert.equal(people[0].birthDate, undefined);
  });

  it("treats string and Date birth dates the same", () => {
    const people = [person("Anna", "Child", "2016-02-01"), person("Caleb", "Child", new Date("2012-02-01")), person("Luke", "Child", "2009-02-01")];
    assert.deepEqual(orders(HouseholdOrderHelper.stamp(people)), { Luke: 0, Caleb: 1, Anna: 2 });
  });
});
