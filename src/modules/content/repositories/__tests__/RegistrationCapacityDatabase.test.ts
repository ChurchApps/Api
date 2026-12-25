import "reflect-metadata";
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it, mock } from "node:test";
import { sql } from "kysely";
import { sqliteFixture } from "../../../../__tests__/sqliteFixture.spec.js";
import type { ContentDatabase } from "../../db/DatabaseTypes.js";
import { registrationPeople } from "../../helpers/registrationPeople.js";

const getDbMock = mock.fn((): unknown => undefined);
mock.module("../../../../shared/infrastructure/KyselyPool.js", { exports: { KyselyPool: { getDb: getDbMock } } });
const { RegistrationRepo } = await import("../RegistrationRepo.js");

const { RegistrationMemberRepo } = await import("../RegistrationMemberRepo.js");
const { RegistrationSelectionChoiceRepo } = await import("../RegistrationSelectionChoiceRepo.js");
const { RegistrationTypeRepo } = await import("../RegistrationTypeRepo.js");
const { RegistrationSelectionRepo } = await import("../RegistrationSelectionRepo.js");

describe("event capacity counts people (SQLite)", () => {
  const db = sqliteFixture<ContentDatabase>("content");
  const repo = new RegistrationRepo();
  before(() => { getDbMock.mock.mockImplementation(() => db); }, { timeout: 180000 });
  after(() => db.destroy());
  beforeEach(async () => {
    await db.deleteFrom("registrationSelectionChoices").execute();
    await db.deleteFrom("registrationMembers").execute();
    await db.deleteFrom("registrations").execute();
    await db.deleteFrom("registrationTypes").execute();
    await db.deleteFrom("registrationSelections").execute();
  });

  let n = 0;
  // members: linked person ids, or null for a typed-in attendee.
  const add = async (id: string, status: string, personId: string | null, members: (string | null)[], churchId = "c1") => {
    n++;
    await sql`insert into registrations (id, churchId, eventId, personId, status, registeredDate) values (${id}, ${churchId}, 'e1', ${personId}, ${status}, ${`2026-01-01 00:00:${String(n % 60).padStart(2, "0")}`})`.execute(db);
    for (const [i, m] of members.entries()) await sql`insert into registrationMembers (id, churchId, registrationId, personId, firstName) values (${id + "-" + i}, ${churchId}, ${id}, ${m}, 'A')`.execute(db);
  };
  const statusOf = async (id: string) => (await repo.load("c1", id)).status;

  it("counts attendees, and the registrant only when they are not listed", async () => {
    const cases: [string | null, (string | null)[], number][] = [["p1", ["p1", "p2"], 2], ["p1", ["p2", "p3"], 3], ["p1", [], 1], [null, [], 1], ["p1", [null, null], 2], [null, ["p2"], 1]];
    let total = 0;
    for (const [i, [personId, members, expected]] of cases.entries()) {
      await add("r" + i, i % 2 ? "pending" : "confirmed", personId, members);
      assert.equal(await repo.countPeople("c1", "r" + i), expected);
      assert.equal(registrationPeople(personId, members.map((m) => ({ personId: m }))), expected);
      total += expected;
    }
    await add("x1", "cancelled", "p8", ["p8"]);
    await add("x2", "waitlisted", "p9", ["p9"]);
    await add("x3", "confirmed", "p9", ["p9"], "c2");
    assert.equal(await repo.countActiveForEvent("c1", "e1"), total);
    assert.equal(await repo.countActiveForEvent("c1", "none"), 0);
  });

  it("finds each registrant and attendee once within the selected church and event", async () => {
    await add("r1", "confirmed", "p1", ["p1", "p2", null, "p9"]);
    await add("r2", "pending", "p3", ["p4"]);
    await add("r3", "cancelled", "p5", ["p6"]);
    await add("r4", "confirmed", "p5", ["p6"], "c2");
    await add("r5", "waitlisted", "p7", ["p8"]);
    await db.updateTable("registrations").set({ eventId: "e2" }).where("id", "=", "r5").execute();
    const ids = [
      "p1", "p2", "p3", "p4", "p5", "p6", "p7", "p8"
    ];
    assert.deepEqual((await repo.loadRegisteredPersonIds("c1", "e1", ids, "r2")).sort(), ["p1", "p2"]);
    assert.deepEqual((await repo.loadRegisteredPersonIds("c1", "e1", ids)).sort(), ["p1", "p2", "p3", "p4"]);
    assert.deepEqual((await repo.loadRegisteredPersonIds("c1", "e2", ids)).sort(), ["p7", "p8"]);
  });

  it("uses the same active attendee count for type availability and admission", async () => {
    const members = new RegistrationMemberRepo();
    const types = new RegistrationTypeRepo();
    const type = await types.save({ churchId: "c1", eventId: "e1", name: "Adult", capacity: 2 });
    const insert = (registrationId: string, churchId = "c1") => members.atomicInsertWithTypeCapacity({ registrationId, churchId, firstName: "A", registrationTypeId: type.id }, type.capacity);
    await add("r1", "pending", "p1", []);
    await add("r2", "confirmed", "p2", []);
    await add("r3", "cancelled", "p3", []);
    await add("r4", "confirmed", "p4", [], "c2");
    assert.equal(await insert("r3"), true);
    assert.equal(await insert("r4", "c2"), true);
    assert.equal(await insert("r1"), true);
    assert.equal(await insert("r2"), true);
    assert.equal(await insert("r2"), false);
    assert.equal(await members.countActiveForType("c1", type.id), 2);
    assert.equal(Number((await types.loadActiveWithUsage("c1", "e1"))[0].used), 2);
    assert.equal((await members.loadForRegistration("c1", "r2")).length, 1);
  });

  it("limits selections by active quantity in this church and admits an exact fit", async () => {
    const choices = new RegistrationSelectionChoiceRepo();
    const selections = new RegistrationSelectionRepo();
    const item = await selections.save({ churchId: "c1", eventId: "e1", name: "Shirt", capacity: 3 });
    const insert = (registrationId: string, quantity?: number, churchId = "c1") => choices.atomicInsertWithCapacityCheck({ registrationId, churchId, quantity, selectionId: item.id }, item.capacity);
    await add("r1", "confirmed", "p1", []);
    await add("r2", "pending", "p2", []);
    await add("r3", "waitlisted", "p3", []);
    await add("r4", "confirmed", "p4", [], "c2");
    assert.equal(await insert("r3", 3), true);
    assert.equal(await insert("r4", 3, "c2"), true);
    assert.equal(await insert("r1", 2), true);
    assert.equal(await insert("r2", 2), false);
    assert.equal(await insert("r2"), true);
    assert.equal(Number((await selections.loadActiveWithUsage("c1", "e1"))[0].used), 3);
    assert.deepEqual((await choices.loadForRegistration("c1", "r2")).map(c => c.quantity), [1]);
  });

  it("takes a family only when the whole family fits", async () => {
    await add("r1", "confirmed", "p1", ["p1", "p2", "p3"]);
    const reg = () => ({ churchId: "c1", eventId: "e1", personId: "p5", status: "confirmed" });
    assert.equal(await repo.atomicInsertWithCapacityCheck(reg(), 5, 3), false);
    assert.equal(await repo.atomicInsertWithCapacityCheck(reg(), 5, 2), true);
    assert.equal(await repo.atomicInsertWithCapacityCheck(reg(), null, 9), true);
  });

  it("restores a cancelled family only when it fits", async () => {
    await add("r1", "confirmed", "p1", ["p1", "p2", "p3"]);
    await add("r2", "cancelled", "p4", ["p4", "p5"]);
    assert.equal(await repo.restoreWithCapacityCheck("c1", "r2", "e1", "confirmed", 4), false);
    assert.equal(await statusOf("r2"), "cancelled");
    assert.equal(await repo.restoreWithCapacityCheck("c1", "r2", "e1", "confirmed", 5), true);
    assert.equal(await statusOf("r2"), "confirmed");
  });

  it("promotes the longest-waiting sign-up that fits", async () => {
    await add("r1", "confirmed", "p1", ["p1", "p2", "p3"]);
    await add("w1", "waitlisted", "p4", ["p4", "p5"]);
    await add("w2", "waitlisted", "p6", ["p6"]);
    assert.equal(await repo.promoteFromWaitlist("c1", "e1", 4, "w1"), null);
    assert.equal((await repo.promoteFromWaitlist("c1", "e1", 4))?.id, "w2");
    assert.equal(await repo.promoteFromWaitlist("c1", "e1", 4), null);
    assert.equal((await repo.promoteFromWaitlist("c1", "e1", 6))?.id, "w1");
  });

  it("removes and admits no one when the event is already over capacity", async () => {
    await add("r1", "confirmed", "p1", ["p1", "p2", "p3"]);
    await add("w1", "waitlisted", "p4", ["p4"]);
    assert.equal(await repo.promoteFromWaitlist("c1", "e1", 2), null);
    assert.equal(await repo.countActiveForEvent("c1", "e1"), 3);
  });
});
