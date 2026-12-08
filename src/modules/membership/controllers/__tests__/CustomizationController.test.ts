import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type { CustomizationManifest } from "@churchapps/customizations";
import { assertObjectContains, objectContains } from "../../../../__tests__/assertHelpers.js";
import type { JsonResult, TestRepos } from "../../__mocks__/CustomizationTestHarness.js";

const { InMemoryMembershipDb } = await import("../../__mocks__/InMemoryMembershipDb.js");

const mockDb = new InMemoryMembershipDb();
let mockId = 0;
const mockDeliverTo = mock.fn(async (..._args: unknown[]) => "delivery1");
mock.module("../../db/index.js", { exports: { getDb: () => mockDb } });
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: { shortId: () => "id" + (++mockId) }, BasePermissions: class {} } });
mock.module("../MembershipBaseController.js", { exports: { MembershipBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../helpers/index.js", { exports: { Permissions: { settings: { edit: { contentType: "Settings", action: "Edit" } } } } });
mock.module("../../../../shared/webhooks/WebhookDispatcher.js", { exports: { WebhookDispatcher: { deliverTo: (...args: unknown[]) => mockDeliverTo(...args) } } });

const { CustomizationController } = await import("../CustomizationController.js");
const { CHURCH_ID, req, res, testRepos, testUser, wire } = await import("../../__mocks__/CustomizationTestHarness.js");

const ADMIN = ["Settings__Edit", "People__View", "People__Edit"];

const safety = (fields = true): CustomizationManifest => ({
  engine: 1,
  id: "safety",
  name: "Child Safety",
  objects: fields ? { person: { fields: [{ key: "bg_status", label: "Background Check", type: "select", choices: ["Pending", "Cleared"] }, { key: "bg_date", label: "Check Date", type: "date" }] } } : {},
  screens: { "person.overview": { slots: { "identity.actions": [{ type: "action", label: "Notify Safety Team", action: "triggerWebhook", webhookKey: "safety-team", permissions: ["MembershipApi.People.Edit"] }] } } }
});
const gl: CustomizationManifest = { engine: 1, id: "gl-codes", name: "GL Codes", objects: { fund: { fields: [{ key: "gl_code", label: "GL Code", type: "text" }] } } };

let repos: TestRepos;
const controller = (perms: string[] = ADMIN) => wire(new CustomizationController(), repos, testUser(perms));
type Row = { packId: string; version: number; enabled: boolean; sort: number; status: string; manifestJson: string };

beforeEach(() => {
  mockDb.reset();
  mockDeliverTo.mock.resetCalls();
  repos = testRepos();
});

const field = (entityType: string, key: string) => repos.customField.loadByKey(CHURCH_ID, entityType, key);

describe("CustomizationController validate", () => {
  it("reports invalid JSON at $", async () => {
    const result = (await controller().validate(req({ body: { manifestJson: "{ not json" } }), res)) as { errors: { message: string }[] };
    // message: expect.stringMatching(/^Invalid JSON: /)
    const message = result.errors?.[0]?.message;
    assert.match(message, /^Invalid JSON: /);
    assert.deepEqual(result, { valid: false, errors: [{ path: "$", message, severity: "error" }], warnings: [], impact: null });
  });

  it("returns schema errors with paths", async () => {
    const result = (await controller().validate(req({ body: { manifest: { engine: 1, id: "Bad Id", name: "x" } } }), res)) as { valid: boolean; errors: { path: string }[] };
    assert.equal(result.valid, false);
    assert.ok(result.errors.map((e) => e.path).includes("id"));
  });

  it("summarizes impact against the pack's current version", async () => {
    await controller().publish(req({ body: { manifest: safety() } }), res);
    const next = safety();
    next.objects.person.fields.push({ key: "pmm_id", label: "PMM Id", type: "text" });
    const result = (await controller().validate(req({ body: { manifestJson: JSON.stringify(next) } }), res)) as { valid: boolean; impact: { fieldsAdded: string[] } };
    assert.equal(result.valid, true);
    assert.deepEqual(result.impact.fieldsAdded, ["person.pmm_id"]);
  });

  it("needs Settings Edit", async () => {
    assert.equal(((await controller(["People__Edit"]).validate(req({ body: { manifest: safety() } }), res)) as JsonResult).status, 401);
  });
});

describe("CustomizationController publish and lifecycle", () => {
  it("rejects an invalid manifest with 400 and writes nothing", async () => {
    const bad = (await controller().publish(req({ body: { manifest: { engine: 1, id: "safety", name: "", objects: { person: { fields: [{ key: "Bad", label: "x", type: "text" }] } } } } }), res)) as JsonResult<{ valid: boolean; errors: unknown[] }>;
    assert.equal(bad.status, 400);
    assert.equal(bad.obj.valid, false);
    assert.ok(bad.obj.errors.length > 0);
    assert.equal(((await controller().publish(req({ body: { manifestJson: "[" } }), res)) as JsonResult).status, 400);
    assert.deepEqual(await repos.churchCustomization.loadLatestPerPack(CHURCH_ID), []);
    assert.deepEqual(await repos.customField.loadByChurch(CHURCH_ID), []);
  });

  it("publishes a version, syncs its fields and lists it", async () => {
    const result = (await controller().publish(req({ body: { manifest: safety() } }), res)) as { customization: Row; impact: { fieldsAdded: string[] }; fieldSync: object; warnings: unknown[] };
    assertObjectContains(result.customization, { packId: "safety", name: "Child Safety", version: 1, enabled: true, status: "published", updatedBy: "user1" });
    assert.deepEqual(result.impact.fieldsAdded.sort(), ["person.bg_date", "person.bg_status"]);
    assert.deepEqual(result.fieldSync, { created: 2, updated: 0, archived: 0 });
    assertObjectContains(await field("person", "bg_status"), { source: "manifest", packId: "safety", archived: false });

    const list = (await controller().getAll(req(), res)) as Row[];
    assert.deepEqual(list.map((r) => [r.packId, r.version]), [["safety", 1]]);
    assert.deepEqual(Object.keys(list[0]).sort(), [
      "enabled", "id", "manifestJson", "name", "packId", "sort", "status", "updatedAt", "updatedBy", "version"
    ]);
  });

  it("GET /active returns enabled packs in sort order plus the merged manifest, for any signed-in user", async () => {
    await controller().publish(req({ body: { manifest: safety() } }), res);
    await controller().publish(req({ body: { manifest: gl } }), res);
    await controller().reorder(req({ body: { packIds: ["gl-codes", "safety"] } }), res);
    const active = (await controller([]).getActive(req(), res)) as { packs: { packId: string; manifest: CustomizationManifest }[]; merged: { packIds: string[]; objects: Record<string, unknown> } };
    assert.deepEqual(active.packs.map((p) => p.packId), ["gl-codes", "safety"]);
    assert.equal(active.packs[1].manifest.name, "Child Safety");
    assert.deepEqual(active.merged.packIds, ["gl-codes", "safety"]);
    assert.deepEqual(Object.keys(active.merged.objects).sort(), ["fund", "person"]);
    assert.equal(((await wire(new CustomizationController(), repos, testUser([], "")).getActive(req(), res)) as JsonResult).status, 401);
  });

  it("toggle disables a pack (archiving its fields, keeping values) and re-enabling restores them", async () => {
    await controller().publish(req({ body: { manifest: safety() } }), res);
    const status = await field("person", "bg_status");
    await repos.customFieldValue.upsert(CHURCH_ID, "person", "p1", status.id, "bg_status", "Cleared");

    const off = (await controller().toggle("safety", req({ body: { enabled: false } }) as never, res)) as Row;
    assertObjectContains(off, { packId: "safety", enabled: false });
    assert.equal((await field("person", "bg_status")).archived, true);
    assertObjectContains((await controller([]).getActive(req(), res)) as { packs: unknown[] }, { packs: [] });
    assert.equal((await repos.customFieldValue.loadForField(CHURCH_ID, "person", status.id)).length, 1);

    await controller().toggle("safety", req({ body: { enabled: true } }) as never, res);
    assert.equal((await field("person", "bg_status")).archived, false);
    assert.equal(((await controller().toggle("safety", req({ body: { enabled: "yes" } }) as never, res)) as JsonResult).status, 400);
    assert.equal(((await controller().toggle("missing", req({ body: { enabled: true } }) as never, res)) as JsonResult).status, 404);
  });

  it("publishing a version without a field archives it; rollback republishes the old version as a new one", async () => {
    await controller().publish(req({ body: { manifest: safety() } }), res);
    const v2 = (await controller().publish(req({ body: { manifest: safety(false) } }), res)) as { fieldSync: object };
    assert.deepEqual(v2.fieldSync, { created: 0, updated: 0, archived: 2 });
    assert.equal((await field("person", "bg_date")).archived, true);

    const rolled = (await controller().rollback("safety", "1", req(), res)) as Row;
    assertObjectContains(rolled, { packId: "safety", version: 3, status: "published" });
    assert.equal(JSON.parse(rolled.manifestJson).objects.person.fields.length, 2);
    assert.equal((await field("person", "bg_date")).archived, false);
    assert.deepEqual(((await controller().getHistory("safety", req(), res)) as Row[]).map((r) => r.version), [3, 2, 1]);
    assert.equal(((await controller().rollback("safety", "9", req(), res)) as JsonResult).status, 404);
    assert.equal(((await controller().rollback("safety", "x", req(), res)) as JsonResult).status, 400);
  });

  it("reorder needs an array of ids", async () => {
    await controller().publish(req({ body: { manifest: safety() } }), res);
    await controller().publish(req({ body: { manifest: gl } }), res);
    assert.deepEqual(await controller().reorder(req({ body: { packIds: ["gl-codes", "safety"] } }), res), { ok: true });
    assert.deepEqual(((await controller().getAll(req(), res)) as Row[]).map((r) => r.packId), ["gl-codes", "safety"]);
    assert.equal(((await controller().reorder(req({ body: { packIds: "safety" } }), res)) as JsonResult).status, 400);
  });

  it("DELETE archives the pack and its fields but never deletes values", async () => {
    await controller().publish(req({ body: { manifest: safety() } }), res);
    await controller().publish(req({ body: { manifest: gl } }), res);
    const status = await field("person", "bg_status");
    await repos.customFieldValue.upsert(CHURCH_ID, "person", "p1", status.id, "bg_status", "Cleared");

    assert.deepEqual(await controller().deletePack("safety", req(), res), {});
    assert.deepEqual(((await controller().getAll(req(), res)) as Row[]).map((r) => r.packId), ["gl-codes"]);
    assert.equal((await field("person", "bg_status")).archived, true);
    assert.equal((await field("fund", "gl_code")).archived, false);
    assert.equal((await repos.customFieldValue.loadForField(CHURCH_ID, "person", status.id)).length, 1);
    assert.equal(((await controller().deletePack("safety", req(), res)) as JsonResult).status, 404);
  });

  it("management endpoints need Settings Edit", async () => {
    const c = controller(["People__Edit"]);
    for (const r of [
      await c.getAll(req(), res),
      await c.getHistory("safety", req(), res),
      await c.publish(req({ body: { manifest: safety() } }), res),
      await c.reorder(req({ body: { packIds: [] } }), res),
      await c.toggle("safety", req({ body: { enabled: true } }) as never, res),
      await c.rollback("safety", "1", req(), res),
      await c.deletePack("safety", req(), res)
    ]) assert.equal((r as JsonResult).status, 401);
  });
});

describe("CustomizationController trigger-webhook", () => {
  const body = { webhookKey: "safety-team", entityType: "person", entityId: "p1" };

  beforeEach(async () => {
    await controller().publish(req({ body: { manifest: safety() } }), res);
    repos.webhook.loadActiveByChurch.mock.mockImplementation(async () => [{ id: "wh1", name: "Safety Team", url: "https://hooks.example.org/x" }]);
  });

  it("delivers to the church webhook a manifest action names", async () => {
    assert.deepEqual(await controller().triggerWebhook(req({ body }), res), { ok: true, deliveryId: "delivery1" });
    const payload = {
      webhookKey: "safety-team",
      packId: "safety",
      entityType: "person",
      entityId: "p1",
      personId: "p1",
      actionLabel: "Notify Safety Team",
      triggeredBy: { userId: "user1", personId: "person1", name: "Pat Admin" }
    };
    assert.ok(mockDeliverTo.mock.calls.some(({ arguments: a }) => a.length === 4 && a[0] === CHURCH_ID && objectContains(a[1], { id: "wh1" }) && a[2] === "customization.action" && objectContains(a[3], payload)));
  });

  it("refuses keys no active pack uses, callers without the action's permissions, and missing webhooks", async () => {
    assert.equal(((await controller().triggerWebhook(req({ body: { ...body, webhookKey: "other" } }), res)) as JsonResult).status, 403);
    assert.equal(((await controller(["People__View"]).triggerWebhook(req({ body }), res)) as JsonResult).status, 401);
    assert.equal(((await controller(["Settings__Edit"]).triggerWebhook(req({ body }), res)) as JsonResult).status, 401);
    repos.webhook.loadActiveByChurch.mock.mockImplementation(async () => [{ id: "wh2", name: "Accounting", url: "https://x" }]);
    assert.equal(((await controller().triggerWebhook(req({ body }), res)) as JsonResult).status, 404);
    await controller().toggle("safety", req({ body: { enabled: false } }) as never, res);
    repos.webhook.loadActiveByChurch.mock.mockImplementation(async () => [{ id: "wh1", name: "Safety Team", url: "https://x" }]);
    assert.equal(((await controller().triggerWebhook(req({ body }), res)) as JsonResult).status, 403);
    assert.equal(mockDeliverTo.mock.callCount(), 0);
  });

  it("matches a webhook by id or by name", () => {
    assert.equal(CustomizationController.webhookMatches({ id: "abc", name: "x" }, "abc"), true);
    assert.equal(CustomizationController.webhookMatches({ id: "1", name: "Safety Team" }, "safety-team"), true);
    assert.equal(CustomizationController.webhookMatches({ id: "1", name: "Safety_Team" }, "safety-team"), true);
    assert.equal(CustomizationController.webhookMatches({ id: "1", name: "Safety" }, "safety-team"), false);
  });
});
