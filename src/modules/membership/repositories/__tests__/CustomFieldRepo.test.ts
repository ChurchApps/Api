import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type { CustomizationManifest } from "@churchapps/customizations";
import { InMemoryMembershipDb } from "../../__mocks__/InMemoryMembershipDb.js";
import { assertObjectContains } from "../../../../__tests__/assertHelpers.js";

const mockDb = new InMemoryMembershipDb();
mock.module("../../db/index.js", { exports: { getDb: () => mockDb } });
let mockId = 0;
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: { shortId: () => "id" + (++mockId) } } });

const { CustomFieldRepo } = await import("../CustomFieldRepo.js");
const { CustomFieldValueRepo } = await import("../CustomFieldValueRepo.js");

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
    assert.deepEqual([a.keyName, b.keyName, c.keyName, d.keyName], ["baptism_date", "baptism_date_2", "baptism_date", "f_2nd_campus"]);
    assert.equal(a.source, "ui");
    assert.equal(a.archived, false);
  });

  it("slugifies an invalid keyName and keeps a valid one", async () => {
    assert.equal((await repo.save({ churchId: C, entityType: "person", keyName: "GL Code", name: "GL" })).keyName, "gl_code");
    assert.equal((await repo.save({ churchId: C, entityType: "group", keyName: "curriculum_url", name: "Curriculum" })).keyName, "curriculum_url");
  });

  it("updates the existing (entityType, keyName) row instead of adding a duplicate", async () => {
    const first = await repo.save({ churchId: C, entityType: "person", keyName: "shirt", name: "Shirt", fieldType: "text" });
    const second = await repo.save({ churchId: C, entityType: "person", keyName: "shirt", name: "Shirt Size", fieldType: "select" });
    assert.equal(second.id, first.id);
    const rows = await repo.loadByChurch(C, "person");
    assert.equal(rows.length, 1);
    assertObjectContains(rows[0], { name: "Shirt Size", fieldType: "select" });
  });

  it("renaming a key carries its values along", async () => {
    const f = await repo.save({ churchId: C, entityType: "person", keyName: "shirt", name: "Shirt" });
    await values.upsert(C, "person", "p1", f.id, "shirt", "L");
    await repo.save({ id: f.id, churchId: C, keyName: "shirt_size" });
    assert.equal((await values.loadForEntity(C, "person", "p1"))[0].fieldKey, "shirt_size");
  });

  it("archive hides a field from default loads; delete removes it", async () => {
    const f = await repo.save({ churchId: C, entityType: "person", name: "Old" });
    await repo.archive(C, f.id);
    assert.equal((await repo.loadByChurch(C, "person")).length, 0);
    assert.equal((await repo.loadByChurch(C, "person", true)).length, 1);
    await repo.delete(C, f.id);
    assert.equal((await repo.loadByChurch(C, "person", true)).length, 0);
  });

  it("is scoped to the church", async () => {
    const f = await repo.save({ churchId: C, entityType: "person", name: "Mine" });
    assert.equal(await repo.loadById("other", f.id), null);
    assert.equal((await repo.loadByChurch("other")).length, 0);
  });

  it("convertToModel parses config and returns archived as a boolean", () => {
    const m = repo.convertToModel({ id: "x", churchId: C, entityType: "person", keyName: "k", name: "K", fieldType: "select", configJson: "{\"choices\":[\"A\"]}", source: "ui", packId: null, archived: 0 as unknown as boolean, sort: 2 });
    assert.deepEqual(m, { id: "x", churchId: C, entityType: "person", keyName: "k", name: "K", fieldType: "select", configJson: "{\"choices\":[\"A\"]}", config: { choices: ["A"] }, source: "ui", packId: null, archived: false, sort: 2 });
  });
});

describe("CustomFieldRepo manifest sync", () => {
  const v1 = pack("safety", {
    person: { fields: [{ key: "bg_status", label: "Background Check", type: "select", choices: ["Pending", "Cleared"] }, { key: "bg_date", label: "Check Date", type: "date" }] },
    fund: { fields: [{ key: "gl_code", label: "GL Code", type: "text" }] }
  });

  it("creates fields, then is a no-op when nothing changed", async () => {
    assert.deepEqual(await repo.syncManifestFields(C, "safety", v1), { created: 3, updated: 0, archived: 0 });
    assert.deepEqual(await repo.syncManifestFields(C, "safety", v1), { created: 0, updated: 0, archived: 0 });
    const status = repo.convertToModel(await repo.loadByKey(C, "person", "bg_status"));
    assertObjectContains(status, { source: "manifest", packId: "safety", fieldType: "select", sort: 0, config: { choices: ["Pending", "Cleared"] } });
  });

  it("archives fields the pack dropped without deleting their values, and restores them when re-added", async () => {
    await repo.syncManifestFields(C, "safety", v1);
    const date = await repo.loadByKey(C, "person", "bg_date");
    await values.upsert(C, "person", "p1", date.id, "bg_date", "2026-01-02");

    const v2 = pack("safety", { person: { fields: [{ key: "bg_status", label: "Screening Status", type: "select", choices: ["Pending", "Cleared"] }] } });
    assert.deepEqual(await repo.syncManifestFields(C, "safety", v2), { created: 0, updated: 1, archived: 2 });
    assert.equal((await repo.loadByKey(C, "person", "bg_date")).archived, true);
    assert.equal((await repo.loadByKey(C, "fund", "gl_code")).archived, true);
    assert.equal((await values.loadForEntity(C, "person", "p1")).length, 1);

    assertObjectContains(await repo.syncManifestFields(C, "safety", v1), { created: 0, archived: 0 });
    assert.equal((await repo.loadByKey(C, "person", "bg_date")).archived, false);
  });

  it("only archives fields owned by the pack being synced", async () => {
    await repo.syncManifestFields(C, "safety", v1);
    await repo.syncManifestFields(C, "gl", pack("gl", { fund: { fields: [{ key: "restricted", label: "Restricted", type: "boolean" }] } }));
    await repo.syncManifestFields(C, "safety", pack("safety", {}));
    assert.equal((await repo.loadByKey(C, "fund", "restricted")).archived, false);
  });

  it("adopts a hand-made field by key but never archives it", async () => {
    await repo.save({ churchId: C, entityType: "person", keyName: "bg_status", name: "BG", fieldType: "text" });
    await repo.syncManifestFields(C, "safety", v1);
    const adopted = await repo.loadByKey(C, "person", "bg_status");
    assertObjectContains(adopted, { source: "ui", packId: null, name: "Background Check", fieldType: "select" });
    await repo.syncManifestFields(C, "safety", pack("safety", {}));
    assert.equal((await repo.loadByKey(C, "person", "bg_status")).archived, false);
  });

  it("syncActivePacks: a later pack wins a shared key, and fields no active pack defines are archived", async () => {
    const a = pack("a", { person: { fields: [{ key: "shared", label: "From A", type: "text" }, { key: "only_a", label: "Only A", type: "text" }] } });
    const b = pack("b", { person: { fields: [{ key: "shared", label: "From B", type: "text" }] } });
    assert.deepEqual(await repo.syncActivePacks(C, [{ packId: "a", manifest: a }, { packId: "b", manifest: b }]), { created: 2, updated: 0, archived: 0 });
    assertObjectContains(await repo.loadByKey(C, "person", "shared"), { packId: "b", name: "From B" });

    // Pack a disabled: only_a is archived, shared stays (b still defines it).
    assert.deepEqual(await repo.syncActivePacks(C, [{ packId: "b", manifest: b }]), { created: 0, updated: 0, archived: 1 });
    assert.equal((await repo.loadByKey(C, "person", "only_a")).archived, true);
    assert.equal((await repo.loadByKey(C, "person", "shared")).archived, false);

    // Re-enabled: restored.
    await repo.syncActivePacks(C, [{ packId: "a", manifest: a }, { packId: "b", manifest: b }]);
    assert.equal((await repo.loadByKey(C, "person", "only_a")).archived, false);
  });

  it("archivePackFields archives a deleted pack's own fields and hands shared ones to the remaining pack", async () => {
    const a = pack("a", { person: { fields: [{ key: "shared", label: "S", type: "text" }, { key: "only_a", label: "Only A", type: "text" }] } });
    const b = pack("b", { person: { fields: [{ key: "shared", label: "S", type: "text" }] } });
    await repo.syncManifestFields(C, "a", a);
    const only = await repo.loadByKey(C, "person", "only_a");
    await values.upsert(C, "person", "p1", only.id, "only_a", "keep me");

    assert.deepEqual(await repo.archivePackFields(C, "a", [{ packId: "b", manifest: b }]), { created: 0, updated: 1, archived: 1 });
    assertObjectContains(await repo.loadByKey(C, "person", "shared"), { packId: "b", archived: false });
    assert.equal((await repo.loadByKey(C, "person", "only_a")).archived, true);
    assert.equal((await values.loadForField(C, "person", only.id))[0].value, "keep me");
  });
});

describe("CustomFieldValueRepo", () => {
  it("upserts one row per (entity, field) and deletes on blank", async () => {
    const first = await values.upsert(C, "fund", "f1", "fld", "gl_code", "4000");
    const second = await values.upsert(C, "fund", "f1", "fld", "gl_code", 4100);
    assert.equal(second.id, first.id);
    assert.equal(second.value, "4100");
    assert.equal(await values.upsert(C, "fund", "f1", "fld", "gl_code", ""), null);
    assert.equal((await values.loadForEntity(C, "fund", "f1")).length, 0);
    await values.upsert(C, "fund", "f1", "fld", "gl_code", true);
    assert.equal((await values.loadForEntity(C, "fund", "f1"))[0].value, "true");
    await values.upsert(C, "fund", "f1", "fld", "gl_code", null);
    assert.equal((await values.loadForEntity(C, "fund", "f1")).length, 0);
  });

  it("batch loads by entity ids and optional keys, and returns [] for no ids", async () => {
    await values.upsert(C, "fund", "f1", "a", "gl_code", "1");
    await values.upsert(C, "fund", "f2", "a", "gl_code", "2");
    await values.upsert(C, "fund", "f2", "b", "restricted", "true");
    await values.upsert(C, "group", "f1", "c", "gl_code", "x");
    assert.deepEqual(await values.loadForEntities(C, "fund", []), []);
    assert.equal((await values.loadForEntities(C, "fund", ["f1", "f2"])).length, 3);
    assert.deepEqual((await values.loadForEntities(C, "fund", ["f1", "f2"], ["gl_code"])).map((v) => v.value).sort(), ["1", "2"]);
    assert.deepEqual(await values.loadForEntities(C, "fund", ["f1"], []), []);
    assert.deepEqual(await values.loadForEntities("other", "fund", ["f1"]), []);
  });

  it("deleteForField removes only that field's values, on that entity type", async () => {
    await values.upsert(C, "fund", "f1", "a", "gl_code", "1");
    await values.upsert(C, "fund", "f1", "b", "restricted", "true");
    // Same field id under another entity type (a legacy route must never reach it).
    await values.upsert(C, "person", "p1", "a", "gl_code", "kept");
    await values.deleteForField(C, "fund", "a");
    assert.deepEqual((await values.loadForEntity(C, "fund", "f1")).map((v) => v.fieldKey), ["restricted"]);
    assert.equal((await values.loadForField(C, "person", "a")).length, 1);
  });
});
