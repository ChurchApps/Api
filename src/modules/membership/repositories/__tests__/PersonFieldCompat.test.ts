import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import { InMemoryMembershipDb } from "../../__mocks__/InMemoryMembershipDb.js";
import { assertObjectContains } from "../../../../__tests__/assertHelpers.js";

const mockDb = new InMemoryMembershipDb();
mock.module("../../db/index.js", { exports: { getDb: () => mockDb } });
let mockId = 0;
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: { shortId: () => "id" + (++mockId) } } });

const { PersonFieldRepo } = await import("../PersonFieldRepo.js");
const { PersonFieldValueRepo } = await import("../PersonFieldValueRepo.js");
const { CustomFieldRepo } = await import("../CustomFieldRepo.js");
const { CustomFieldValueRepo } = await import("../CustomFieldValueRepo.js");

// /membership/personfields and /personfieldvalues now read and write the unified customFields tables
// (entityType "person") but keep their legacy shapes for B1Admin, list rules, workflows and GDPR export.
const C = "church1";
const fields = new PersonFieldRepo();
const values = new PersonFieldValueRepo();
const custom = new CustomFieldRepo();
const customValues = new CustomFieldValueRepo();
const choices = JSON.stringify([{ value: "S", text: "Small" }, { value: "L", text: "Large" }]);

beforeEach(() => mockDb.reset());

describe("PersonFieldRepo over customFields", () => {
  it("stores a legacy field as a person custom field and reads it back in the legacy shape", async () => {
    const saved = await fields.save({ churchId: C, name: "Shirt Size", fieldType: "Multiple Choice", choices, sort: 3 });
    const row = await custom.loadById(C, saved.id);
    assertObjectContains(row, { entityType: "person", keyName: "shirt_size", fieldType: "select", source: "ui", sort: 3 });
    assert.deepEqual(JSON.parse(row.configJson), { choices: JSON.parse(choices) });
    assert.deepEqual(await fields.load(C, saved.id), { id: saved.id, churchId: C, name: "Shirt Size", fieldType: "Multiple Choice", choices, sort: 3 });
  });

  it("maps every legacy type both ways", async () => {
    const legacy = ["Textbox", "Whole Number", "Decimal", "Date", "Yes/No", "Multiple Choice"];
    for (const t of legacy) await fields.save({ churchId: C, name: t, fieldType: t });
    assert.deepEqual((await custom.loadByChurch(C, "person")).map((r) => r.fieldType).sort(), ["boolean", "date", "decimal", "number", "select", "text"]);
    assert.deepEqual((await fields.loadAll(C)).map((f) => f.fieldType).sort(), [...legacy].sort());
  });

  it("keeps a richer engine type when the legacy UI saves the same legacy label back", async () => {
    const f = await custom.save({ churchId: C, entityType: "person", keyName: "bio", name: "Bio", fieldType: "textarea", configJson: JSON.stringify({ permissions: { view: "MembershipApi.People.Edit" } }) });
    assert.equal((await fields.load(C, f.id)).fieldType, "Textbox");
    await fields.save({ id: f.id, churchId: C, name: "Biography", fieldType: "Textbox", sort: 1 });
    const row = await custom.loadById(C, f.id);
    assertObjectContains(row, { name: "Biography", fieldType: "textarea", keyName: "bio" });
    assert.deepEqual(JSON.parse(row.configJson), { permissions: { view: "MembershipApi.People.Edit" } });
  });

  it("shows manifest choices as legacy { value, text } and hides archived and non-person fields", async () => {
    const f = await custom.save({ churchId: C, entityType: "person", keyName: "bg", name: "BG", fieldType: "select", configJson: JSON.stringify({ choices: ["Pending", { value: "ok", label: "Cleared" }] }) });
    await custom.save({ churchId: C, entityType: "fund", keyName: "gl", name: "GL", fieldType: "text" });
    const old = await custom.save({ churchId: C, entityType: "person", keyName: "old", name: "Old", fieldType: "text" });
    await custom.archive(C, old.id);
    const all = await fields.loadAll(C);
    assert.deepEqual(all.map((x) => x.id), [f.id]);
    assert.deepEqual(JSON.parse(all[0].choices), [{ value: "Pending", text: "Pending" }, { value: "ok", label: "Cleared", text: "Cleared" }]);
    // List rules may still reference an archived field by id.
    assert.equal((await fields.load(C, old.id))?.name, "Old");
  });

  it("delete removes the field (the controller deletes its values first)", async () => {
    const f = await fields.save({ churchId: C, name: "Temp", fieldType: "Textbox" });
    await values.upsert(C, "p1", f.id, "x");
    await values.deleteForField(C, f.id);
    await fields.delete(C, f.id);
    assert.equal(await fields.load(C, f.id), null);
    assert.deepEqual(await customValues.loadForField(C, "person", f.id), []);
  });
});

describe("PersonFieldValueRepo over customFieldValues", () => {
  it("upserts by (person, field), clears on blank and returns the legacy shape", async () => {
    const f = await fields.save({ churchId: C, name: "Baptism Date", fieldType: "Date" });
    // upsert doesn't read the row back, so the returned legacy shape has no id.
    assert.deepEqual(await values.upsert(C, "p1", f.id, "2024-05-01"), { id: undefined, churchId: C, personId: "p1", fieldId: f.id, value: "2024-05-01" });
    const [{ id: firstId }] = await values.loadForPerson(C, "p1");
    assertObjectContains(await values.upsert(C, "p1", f.id, "2024-06-01"), { value: "2024-06-01" });
    const entityValues = await customValues.loadForEntity(C, "person", "p1");
    assert.equal(entityValues.length, 1);
    assertObjectContains(entityValues[0], { entityType: "person", entityId: "p1", fieldKey: "baptism_date", value: "2024-06-01" });
    assert.deepEqual(await values.loadForPerson(C, "p1"), [{ id: firstId, churchId: C, personId: "p1", fieldId: f.id, value: "2024-06-01" }]);
    assert.equal((await values.loadForField(C, f.id)).length, 1);
    assertObjectContains(await values.loadForPersonField(C, "p1", f.id), { value: "2024-06-01" });

    assert.equal(await values.upsert(C, "p1", f.id, ""), null);
    assert.deepEqual(await values.loadForPerson(C, "p1"), []);
  });

  it("ignores values for a field that isn't one of the church's person fields", async () => {
    const fund = await custom.save({ churchId: C, entityType: "fund", keyName: "gl", name: "GL" });
    assert.equal(await values.upsert(C, "p1", fund.id, "x"), null);
    assert.equal(await values.upsert(C, "p1", "missing", "x"), null);
    assert.deepEqual(await customValues.loadForEntity(C, "person", "p1"), []);
  });

  it("loadForField only returns person values", async () => {
    const f = await fields.save({ churchId: C, name: "Shared", fieldType: "Textbox" });
    await values.upsert(C, "p1", f.id, "a");
    await mockDb.insertInto("customFieldValues").values({ id: "stray", churchId: C, entityType: "group", entityId: "g1", fieldId: f.id, fieldKey: "shared", value: "b" }).execute();
    assert.deepEqual((await values.loadForField(C, f.id)).map((v) => v.personId), ["p1"]);
  });
});
