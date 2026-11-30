import "reflect-metadata";
import type { CustomizationManifest } from "@churchapps/customizations";
import { InMemoryMembershipDb } from "../../__mocks__/InMemoryMembershipDb";

const mockDb = new InMemoryMembershipDb();
jest.mock("../../db/index", () => ({ getDb: () => mockDb }));
let mockId = 0;
jest.mock("@churchapps/apihelper", () => ({ UniqueIdHelper: { shortId: () => "id" + (++mockId) } }));

import { CustomFieldRepo } from "../CustomFieldRepo";
import { CustomFieldValueRepo } from "../CustomFieldValueRepo";

const C = "church1";
const repo = new CustomFieldRepo();
const values = new CustomFieldValueRepo();

const pack = (id: string, objects: CustomizationManifest["objects"]): CustomizationManifest => ({ engine: 1, id, name: id, objects });

beforeEach(() => mockDb.reset());

describe("CustomFieldRepo.save", () => {
  it("generates a unique slug keyName when none is given", async () => {
    const a = await repo.save({ churchId: C, entityType: "person", name: "Baptism Date", fieldType: "date" });
    const b = await repo.save({ churchId: C, entityType: "person", name: "Baptism Date!", fieldType: "date" });
    const c = await repo.save({ churchId: C, entityType: "fund", name: "Baptism Date", fieldType: "date" });
    const d = await repo.save({ churchId: C, entityType: "person", name: "2nd Campus", fieldType: "text" });
    expect([a.keyName, b.keyName, c.keyName, d.keyName]).toEqual(["baptism_date", "baptism_date_2", "baptism_date", "f_2nd_campus"]);
    expect(a.source).toBe("ui");
    expect(a.archived).toBe(false);
  });

  it("slugifies an invalid keyName and keeps a valid one", async () => {
    expect((await repo.save({ churchId: C, entityType: "person", keyName: "GL Code", name: "GL" })).keyName).toBe("gl_code");
    expect((await repo.save({ churchId: C, entityType: "group", keyName: "curriculum_url", name: "Curriculum" })).keyName).toBe("curriculum_url");
  });

  it("updates the existing (entityType, keyName) row instead of adding a duplicate", async () => {
    const first = await repo.save({ churchId: C, entityType: "person", keyName: "shirt", name: "Shirt", fieldType: "text" });
    const second = await repo.save({ churchId: C, entityType: "person", keyName: "shirt", name: "Shirt Size", fieldType: "select" });
    expect(second.id).toBe(first.id);
    const rows = await repo.loadByChurch(C, "person");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ name: "Shirt Size", fieldType: "select" });
  });

  it("renaming a key carries its values along", async () => {
    const f = await repo.save({ churchId: C, entityType: "person", keyName: "shirt", name: "Shirt" });
    await values.upsert(C, "person", "p1", f.id, "shirt", "L");
    await repo.save({ id: f.id, churchId: C, keyName: "shirt_size" });
    expect((await values.loadForEntity(C, "person", "p1"))[0].fieldKey).toBe("shirt_size");
  });

  it("archive hides a field from default loads; delete removes it", async () => {
    const f = await repo.save({ churchId: C, entityType: "person", name: "Old" });
    await repo.archive(C, f.id);
    expect(await repo.loadByChurch(C, "person")).toHaveLength(0);
    expect(await repo.loadByChurch(C, "person", true)).toHaveLength(1);
    await repo.delete(C, f.id);
    expect(await repo.loadByChurch(C, "person", true)).toHaveLength(0);
  });

  it("is scoped to the church", async () => {
    const f = await repo.save({ churchId: C, entityType: "person", name: "Mine" });
    expect(await repo.loadById("other", f.id)).toBeNull();
    expect(await repo.loadByChurch("other")).toHaveLength(0);
  });

  it("convertToModel parses config and returns archived as a boolean", () => {
    const m = repo.convertToModel({ id: "x", churchId: C, entityType: "person", keyName: "k", name: "K", fieldType: "select", configJson: "{\"choices\":[\"A\"]}", source: "ui", packId: null, archived: 0 as unknown as boolean, sort: 2 });
    expect(m).toEqual({ id: "x", churchId: C, entityType: "person", keyName: "k", name: "K", fieldType: "select", configJson: "{\"choices\":[\"A\"]}", config: { choices: ["A"] }, source: "ui", packId: null, archived: false, sort: 2 });
  });
});

describe("CustomFieldRepo manifest sync", () => {
  const v1 = pack("safety", {
    person: { fields: [{ key: "bg_status", label: "Background Check", type: "select", choices: ["Pending", "Cleared"] }, { key: "bg_date", label: "Check Date", type: "date" }] },
    fund: { fields: [{ key: "gl_code", label: "GL Code", type: "text" }] }
  });

  it("creates fields, then is a no-op when nothing changed", async () => {
    expect(await repo.syncManifestFields(C, "safety", v1)).toEqual({ created: 3, updated: 0, archived: 0 });
    expect(await repo.syncManifestFields(C, "safety", v1)).toEqual({ created: 0, updated: 0, archived: 0 });
    const status = repo.convertToModel(await repo.loadByKey(C, "person", "bg_status"));
    expect(status).toMatchObject({ source: "manifest", packId: "safety", fieldType: "select", sort: 0, config: { choices: ["Pending", "Cleared"] } });
  });

  it("archives fields the pack dropped without deleting their values, and restores them when re-added", async () => {
    await repo.syncManifestFields(C, "safety", v1);
    const date = await repo.loadByKey(C, "person", "bg_date");
    await values.upsert(C, "person", "p1", date.id, "bg_date", "2026-01-02");

    const v2 = pack("safety", { person: { fields: [{ key: "bg_status", label: "Screening Status", type: "select", choices: ["Pending", "Cleared"] }] } });
    expect(await repo.syncManifestFields(C, "safety", v2)).toEqual({ created: 0, updated: 1, archived: 2 });
    expect((await repo.loadByKey(C, "person", "bg_date")).archived).toBe(true);
    expect((await repo.loadByKey(C, "fund", "gl_code")).archived).toBe(true);
    expect(await values.loadForEntity(C, "person", "p1")).toHaveLength(1);

    expect(await repo.syncManifestFields(C, "safety", v1)).toMatchObject({ created: 0, archived: 0 });
    expect((await repo.loadByKey(C, "person", "bg_date")).archived).toBe(false);
  });

  it("only archives fields owned by the pack being synced", async () => {
    await repo.syncManifestFields(C, "safety", v1);
    await repo.syncManifestFields(C, "gl", pack("gl", { fund: { fields: [{ key: "restricted", label: "Restricted", type: "boolean" }] } }));
    await repo.syncManifestFields(C, "safety", pack("safety", {}));
    expect((await repo.loadByKey(C, "fund", "restricted")).archived).toBe(false);
  });

  it("adopts a hand-made field by key but never archives it", async () => {
    await repo.save({ churchId: C, entityType: "person", keyName: "bg_status", name: "BG", fieldType: "text" });
    await repo.syncManifestFields(C, "safety", v1);
    const adopted = await repo.loadByKey(C, "person", "bg_status");
    expect(adopted).toMatchObject({ source: "ui", packId: null, name: "Background Check", fieldType: "select" });
    await repo.syncManifestFields(C, "safety", pack("safety", {}));
    expect((await repo.loadByKey(C, "person", "bg_status")).archived).toBe(false);
  });

  it("syncActivePacks: a later pack wins a shared key, and fields no active pack defines are archived", async () => {
    const a = pack("a", { person: { fields: [{ key: "shared", label: "From A", type: "text" }, { key: "only_a", label: "Only A", type: "text" }] } });
    const b = pack("b", { person: { fields: [{ key: "shared", label: "From B", type: "text" }] } });
    expect(await repo.syncActivePacks(C, [{ packId: "a", manifest: a }, { packId: "b", manifest: b }])).toEqual({ created: 2, updated: 0, archived: 0 });
    expect(await repo.loadByKey(C, "person", "shared")).toMatchObject({ packId: "b", name: "From B" });

    // Pack a disabled: only_a is archived, shared stays (b still defines it).
    expect(await repo.syncActivePacks(C, [{ packId: "b", manifest: b }])).toEqual({ created: 0, updated: 0, archived: 1 });
    expect((await repo.loadByKey(C, "person", "only_a")).archived).toBe(true);
    expect((await repo.loadByKey(C, "person", "shared")).archived).toBe(false);

    // Re-enabled: restored.
    await repo.syncActivePacks(C, [{ packId: "a", manifest: a }, { packId: "b", manifest: b }]);
    expect((await repo.loadByKey(C, "person", "only_a")).archived).toBe(false);
  });

  it("archivePackFields archives a deleted pack's own fields and hands shared ones to the remaining pack", async () => {
    const a = pack("a", { person: { fields: [{ key: "shared", label: "S", type: "text" }, { key: "only_a", label: "Only A", type: "text" }] } });
    const b = pack("b", { person: { fields: [{ key: "shared", label: "S", type: "text" }] } });
    await repo.syncManifestFields(C, "a", a);
    const only = await repo.loadByKey(C, "person", "only_a");
    await values.upsert(C, "person", "p1", only.id, "only_a", "keep me");

    expect(await repo.archivePackFields(C, "a", [{ packId: "b", manifest: b }])).toEqual({ created: 0, updated: 1, archived: 1 });
    expect(await repo.loadByKey(C, "person", "shared")).toMatchObject({ packId: "b", archived: false });
    expect((await repo.loadByKey(C, "person", "only_a")).archived).toBe(true);
    expect((await values.loadForField(C, "person", only.id))[0].value).toBe("keep me");
  });
});

describe("CustomFieldValueRepo", () => {
  it("upserts one row per (entity, field) and deletes on blank", async () => {
    const first = await values.upsert(C, "fund", "f1", "fld", "gl_code", "4000");
    const second = await values.upsert(C, "fund", "f1", "fld", "gl_code", 4100);
    expect(second.id).toBe(first.id);
    expect(second.value).toBe("4100");
    expect(await values.upsert(C, "fund", "f1", "fld", "gl_code", "")).toBeNull();
    expect(await values.loadForEntity(C, "fund", "f1")).toHaveLength(0);
    await values.upsert(C, "fund", "f1", "fld", "gl_code", true);
    expect((await values.loadForEntity(C, "fund", "f1"))[0].value).toBe("true");
    await values.upsert(C, "fund", "f1", "fld", "gl_code", null);
    expect(await values.loadForEntity(C, "fund", "f1")).toHaveLength(0);
  });

  it("batch loads by entity ids and optional keys, and returns [] for no ids", async () => {
    await values.upsert(C, "fund", "f1", "a", "gl_code", "1");
    await values.upsert(C, "fund", "f2", "a", "gl_code", "2");
    await values.upsert(C, "fund", "f2", "b", "restricted", "true");
    await values.upsert(C, "group", "f1", "c", "gl_code", "x");
    expect(await values.loadForEntities(C, "fund", [])).toEqual([]);
    expect(await values.loadForEntities(C, "fund", ["f1", "f2"])).toHaveLength(3);
    expect((await values.loadForEntities(C, "fund", ["f1", "f2"], ["gl_code"])).map((v) => v.value).sort()).toEqual(["1", "2"]);
    expect(await values.loadForEntities(C, "fund", ["f1"], [])).toEqual([]);
    expect(await values.loadForEntities("other", "fund", ["f1"])).toEqual([]);
  });

  it("deleteForField removes only that field's values, on that entity type", async () => {
    await values.upsert(C, "fund", "f1", "a", "gl_code", "1");
    await values.upsert(C, "fund", "f1", "b", "restricted", "true");
    // Same field id under another entity type (a legacy route must never reach it).
    await values.upsert(C, "person", "p1", "a", "gl_code", "kept");
    await values.deleteForField(C, "fund", "a");
    expect((await values.loadForEntity(C, "fund", "f1")).map((v) => v.fieldKey)).toEqual(["restricted"]);
    expect(await values.loadForField(C, "person", "a")).toHaveLength(1);
  });
});
