import "reflect-metadata";
import { InMemoryMembershipDb } from "../../__mocks__/InMemoryMembershipDb";

const mockDb = new InMemoryMembershipDb();
jest.mock("../../db/index", () => ({ getDb: () => mockDb }));
let mockId = 0;
jest.mock("@churchapps/apihelper", () => ({ UniqueIdHelper: { shortId: () => "id" + (++mockId) } }));

import { PersonFieldRepo } from "../PersonFieldRepo";
import { PersonFieldValueRepo } from "../PersonFieldValueRepo";
import { CustomFieldRepo } from "../CustomFieldRepo";
import { CustomFieldValueRepo } from "../CustomFieldValueRepo";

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
    expect(row).toMatchObject({ entityType: "person", keyName: "shirt_size", fieldType: "select", source: "ui", sort: 3 });
    expect(JSON.parse(row.configJson)).toEqual({ choices: JSON.parse(choices) });
    expect(await fields.load(C, saved.id)).toEqual({ id: saved.id, churchId: C, name: "Shirt Size", fieldType: "Multiple Choice", choices, sort: 3 });
  });

  it("maps every legacy type both ways", async () => {
    const legacy = ["Textbox", "Whole Number", "Decimal", "Date", "Yes/No", "Multiple Choice"];
    for (const t of legacy) await fields.save({ churchId: C, name: t, fieldType: t });
    expect((await custom.loadByChurch(C, "person")).map((r) => r.fieldType).sort()).toEqual(["boolean", "date", "decimal", "number", "select", "text"]);
    expect((await fields.loadAll(C)).map((f) => f.fieldType).sort()).toEqual([...legacy].sort());
  });

  it("keeps a richer engine type when the legacy UI saves the same legacy label back", async () => {
    const f = await custom.save({ churchId: C, entityType: "person", keyName: "bio", name: "Bio", fieldType: "textarea", configJson: JSON.stringify({ permissions: { view: "MembershipApi.People.Edit" } }) });
    expect((await fields.load(C, f.id)).fieldType).toBe("Textbox");
    await fields.save({ id: f.id, churchId: C, name: "Biography", fieldType: "Textbox", sort: 1 });
    const row = await custom.loadById(C, f.id);
    expect(row).toMatchObject({ name: "Biography", fieldType: "textarea", keyName: "bio" });
    expect(JSON.parse(row.configJson)).toEqual({ permissions: { view: "MembershipApi.People.Edit" } });
  });

  it("shows manifest choices as legacy { value, text } and hides archived and non-person fields", async () => {
    const f = await custom.save({ churchId: C, entityType: "person", keyName: "bg", name: "BG", fieldType: "select", configJson: JSON.stringify({ choices: ["Pending", { value: "ok", label: "Cleared" }] }) });
    await custom.save({ churchId: C, entityType: "fund", keyName: "gl", name: "GL", fieldType: "text" });
    const old = await custom.save({ churchId: C, entityType: "person", keyName: "old", name: "Old", fieldType: "text" });
    await custom.archive(C, old.id);
    const all = await fields.loadAll(C);
    expect(all.map((x) => x.id)).toEqual([f.id]);
    expect(JSON.parse(all[0].choices)).toEqual([{ value: "Pending", text: "Pending" }, { value: "ok", label: "Cleared", text: "Cleared" }]);
    // List rules may still reference an archived field by id.
    expect((await fields.load(C, old.id))?.name).toBe("Old");
  });

  it("delete removes the field (the controller deletes its values first)", async () => {
    const f = await fields.save({ churchId: C, name: "Temp", fieldType: "Textbox" });
    await values.upsert(C, "p1", f.id, "x");
    await values.deleteForField(C, f.id);
    await fields.delete(C, f.id);
    expect(await fields.load(C, f.id)).toBeNull();
    expect(await customValues.loadForField(C, "person", f.id)).toEqual([]);
  });
});

describe("PersonFieldValueRepo over customFieldValues", () => {
  it("upserts by (person, field), clears on blank and returns the legacy shape", async () => {
    const f = await fields.save({ churchId: C, name: "Baptism Date", fieldType: "Date" });
    // upsert doesn't read the row back, so the returned legacy shape has no id.
    expect(await values.upsert(C, "p1", f.id, "2024-05-01")).toEqual({ churchId: C, personId: "p1", fieldId: f.id, value: "2024-05-01" });
    const [{ id: firstId }] = await values.loadForPerson(C, "p1");
    expect(await values.upsert(C, "p1", f.id, "2024-06-01")).toMatchObject({ value: "2024-06-01" });
    expect(await customValues.loadForEntity(C, "person", "p1")).toEqual([expect.objectContaining({ entityType: "person", entityId: "p1", fieldKey: "baptism_date", value: "2024-06-01" })]);
    expect(await values.loadForPerson(C, "p1")).toEqual([{ id: firstId, churchId: C, personId: "p1", fieldId: f.id, value: "2024-06-01" }]);
    expect(await values.loadForField(C, f.id)).toHaveLength(1);
    expect(await values.loadForPersonField(C, "p1", f.id)).toMatchObject({ value: "2024-06-01" });

    expect(await values.upsert(C, "p1", f.id, "")).toBeNull();
    expect(await values.loadForPerson(C, "p1")).toEqual([]);
  });

  it("ignores values for a field that isn't one of the church's person fields", async () => {
    const fund = await custom.save({ churchId: C, entityType: "fund", keyName: "gl", name: "GL" });
    expect(await values.upsert(C, "p1", fund.id, "x")).toBeNull();
    expect(await values.upsert(C, "p1", "missing", "x")).toBeNull();
    expect(await customValues.loadForEntity(C, "person", "p1")).toEqual([]);
  });

  it("loadForField only returns person values", async () => {
    const f = await fields.save({ churchId: C, name: "Shared", fieldType: "Textbox" });
    await values.upsert(C, "p1", f.id, "a");
    await mockDb.insertInto("customFieldValues").values({ id: "stray", churchId: C, entityType: "group", entityId: "g1", fieldId: f.id, fieldKey: "shared", value: "b" }).execute();
    expect((await values.loadForField(C, f.id)).map((v) => v.personId)).toEqual(["p1"]);
  });
});
