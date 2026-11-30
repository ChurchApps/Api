import "reflect-metadata";
import type { CustomizationManifest } from "@churchapps/customizations";
import { InMemoryMembershipDb } from "../../__mocks__/InMemoryMembershipDb";

const mockDb = new InMemoryMembershipDb();
let mockId = 0;
const mockDeliverTo = jest.fn(async (..._args: unknown[]) => "delivery1");
jest.mock("../../db/index", () => ({ getDb: () => mockDb }));
jest.mock("@churchapps/apihelper", () => ({ UniqueIdHelper: { shortId: () => "id" + (++mockId) }, BasePermissions: class {} }));
jest.mock("../MembershipBaseController", () => ({ MembershipBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } }));
jest.mock("../../helpers/index", () => ({ Permissions: { settings: { edit: { contentType: "Settings", action: "Edit" } } } }));
jest.mock("../../../../shared/webhooks/WebhookDispatcher", () => ({ WebhookDispatcher: { deliverTo: (...args: unknown[]) => mockDeliverTo(...args) } }));

import { CustomizationController } from "../CustomizationController";
import { CHURCH_ID, req, res, testRepos, testUser, wire, type JsonResult, type TestRepos } from "../../__mocks__/CustomizationTestHarness";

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
  mockDeliverTo.mockClear();
  repos = testRepos();
});

const field = (entityType: string, key: string) => repos.customField.loadByKey(CHURCH_ID, entityType, key);

describe("CustomizationController validate", () => {
  it("reports invalid JSON at $", async () => {
    expect(await controller().validate(req({ body: { manifestJson: "{ not json" } }), res)).toEqual({ valid: false, errors: [{ path: "$", message: expect.stringMatching(/^Invalid JSON: /), severity: "error" }], warnings: [], impact: null });
  });

  it("returns schema errors with paths", async () => {
    const result = (await controller().validate(req({ body: { manifest: { engine: 1, id: "Bad Id", name: "x" } } }), res)) as { valid: boolean; errors: { path: string }[] };
    expect(result.valid).toBe(false);
    expect(result.errors.map((e) => e.path)).toContain("id");
  });

  it("summarizes impact against the pack's current version", async () => {
    await controller().publish(req({ body: { manifest: safety() } }), res);
    const next = safety();
    next.objects.person.fields.push({ key: "pmm_id", label: "PMM Id", type: "text" });
    const result = (await controller().validate(req({ body: { manifestJson: JSON.stringify(next) } }), res)) as { valid: boolean; impact: { fieldsAdded: string[] } };
    expect(result.valid).toBe(true);
    expect(result.impact.fieldsAdded).toEqual(["person.pmm_id"]);
  });

  it("needs Settings Edit", async () => {
    expect(((await controller(["People__Edit"]).validate(req({ body: { manifest: safety() } }), res)) as JsonResult).status).toBe(401);
  });
});

describe("CustomizationController publish and lifecycle", () => {
  it("rejects an invalid manifest with 400 and writes nothing", async () => {
    const bad = (await controller().publish(req({ body: { manifest: { engine: 1, id: "safety", name: "", objects: { person: { fields: [{ key: "Bad", label: "x", type: "text" }] } } } } }), res)) as JsonResult<{ valid: boolean; errors: unknown[] }>;
    expect(bad.status).toBe(400);
    expect(bad.obj.valid).toBe(false);
    expect(bad.obj.errors.length).toBeGreaterThan(0);
    expect(((await controller().publish(req({ body: { manifestJson: "[" } }), res)) as JsonResult).status).toBe(400);
    expect(await repos.churchCustomization.loadLatestPerPack(CHURCH_ID)).toEqual([]);
    expect(await repos.customField.loadByChurch(CHURCH_ID)).toEqual([]);
  });

  it("publishes a version, syncs its fields and lists it", async () => {
    const result = (await controller().publish(req({ body: { manifest: safety() } }), res)) as { customization: Row; impact: { fieldsAdded: string[] }; fieldSync: object; warnings: unknown[] };
    expect(result.customization).toMatchObject({ packId: "safety", name: "Child Safety", version: 1, enabled: true, status: "published", updatedBy: "user1" });
    expect(result.impact.fieldsAdded.sort()).toEqual(["person.bg_date", "person.bg_status"]);
    expect(result.fieldSync).toEqual({ created: 2, updated: 0, archived: 0 });
    expect(await field("person", "bg_status")).toMatchObject({ source: "manifest", packId: "safety", archived: false });

    const list = (await controller().getAll(req(), res)) as Row[];
    expect(list.map((r) => [r.packId, r.version])).toEqual([["safety", 1]]);
    expect(Object.keys(list[0]).sort()).toEqual([
      "enabled", "id", "manifestJson", "name", "packId", "sort", "status", "updatedAt", "updatedBy", "version"
    ]);
  });

  it("GET /active returns enabled packs in sort order plus the merged manifest, for any signed-in user", async () => {
    await controller().publish(req({ body: { manifest: safety() } }), res);
    await controller().publish(req({ body: { manifest: gl } }), res);
    await controller().reorder(req({ body: { packIds: ["gl-codes", "safety"] } }), res);
    const active = (await controller([]).getActive(req(), res)) as { packs: { packId: string; manifest: CustomizationManifest }[]; merged: { packIds: string[]; objects: Record<string, unknown> } };
    expect(active.packs.map((p) => p.packId)).toEqual(["gl-codes", "safety"]);
    expect(active.packs[1].manifest.name).toBe("Child Safety");
    expect(active.merged.packIds).toEqual(["gl-codes", "safety"]);
    expect(Object.keys(active.merged.objects).sort()).toEqual(["fund", "person"]);
    expect(((await wire(new CustomizationController(), repos, testUser([], "")).getActive(req(), res)) as JsonResult).status).toBe(401);
  });

  it("toggle disables a pack (archiving its fields, keeping values) and re-enabling restores them", async () => {
    await controller().publish(req({ body: { manifest: safety() } }), res);
    const status = await field("person", "bg_status");
    await repos.customFieldValue.upsert(CHURCH_ID, "person", "p1", status.id, "bg_status", "Cleared");

    const off = (await controller().toggle("safety", req({ body: { enabled: false } }) as never, res)) as Row;
    expect(off).toMatchObject({ packId: "safety", enabled: false });
    expect((await field("person", "bg_status")).archived).toBe(true);
    expect((await controller([]).getActive(req(), res)) as { packs: unknown[] }).toMatchObject({ packs: [] });
    expect(await repos.customFieldValue.loadForField(CHURCH_ID, "person", status.id)).toHaveLength(1);

    await controller().toggle("safety", req({ body: { enabled: true } }) as never, res);
    expect((await field("person", "bg_status")).archived).toBe(false);
    expect(((await controller().toggle("safety", req({ body: { enabled: "yes" } }) as never, res)) as JsonResult).status).toBe(400);
    expect(((await controller().toggle("missing", req({ body: { enabled: true } }) as never, res)) as JsonResult).status).toBe(404);
  });

  it("publishing a version without a field archives it; rollback republishes the old version as a new one", async () => {
    await controller().publish(req({ body: { manifest: safety() } }), res);
    const v2 = (await controller().publish(req({ body: { manifest: safety(false) } }), res)) as { fieldSync: object };
    expect(v2.fieldSync).toEqual({ created: 0, updated: 0, archived: 2 });
    expect((await field("person", "bg_date")).archived).toBe(true);

    const rolled = (await controller().rollback("safety", "1", req(), res)) as Row;
    expect(rolled).toMatchObject({ packId: "safety", version: 3, status: "published" });
    expect(JSON.parse(rolled.manifestJson).objects.person.fields).toHaveLength(2);
    expect((await field("person", "bg_date")).archived).toBe(false);
    expect(((await controller().getHistory("safety", req(), res)) as Row[]).map((r) => r.version)).toEqual([3, 2, 1]);
    expect(((await controller().rollback("safety", "9", req(), res)) as JsonResult).status).toBe(404);
    expect(((await controller().rollback("safety", "x", req(), res)) as JsonResult).status).toBe(400);
  });

  it("reorder needs an array of ids", async () => {
    await controller().publish(req({ body: { manifest: safety() } }), res);
    await controller().publish(req({ body: { manifest: gl } }), res);
    expect(await controller().reorder(req({ body: { packIds: ["gl-codes", "safety"] } }), res)).toEqual({ ok: true });
    expect(((await controller().getAll(req(), res)) as Row[]).map((r) => r.packId)).toEqual(["gl-codes", "safety"]);
    expect(((await controller().reorder(req({ body: { packIds: "safety" } }), res)) as JsonResult).status).toBe(400);
  });

  it("DELETE archives the pack and its fields but never deletes values", async () => {
    await controller().publish(req({ body: { manifest: safety() } }), res);
    await controller().publish(req({ body: { manifest: gl } }), res);
    const status = await field("person", "bg_status");
    await repos.customFieldValue.upsert(CHURCH_ID, "person", "p1", status.id, "bg_status", "Cleared");

    expect(await controller().deletePack("safety", req(), res)).toEqual({});
    expect(((await controller().getAll(req(), res)) as Row[]).map((r) => r.packId)).toEqual(["gl-codes"]);
    expect((await field("person", "bg_status")).archived).toBe(true);
    expect((await field("fund", "gl_code")).archived).toBe(false);
    expect(await repos.customFieldValue.loadForField(CHURCH_ID, "person", status.id)).toHaveLength(1);
    expect(((await controller().deletePack("safety", req(), res)) as JsonResult).status).toBe(404);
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
    ]) expect((r as JsonResult).status).toBe(401);
  });
});

describe("CustomizationController trigger-webhook", () => {
  const body = { webhookKey: "safety-team", entityType: "person", entityId: "p1" };

  beforeEach(async () => {
    await controller().publish(req({ body: { manifest: safety() } }), res);
    repos.webhook.loadActiveByChurch.mockResolvedValue([{ id: "wh1", name: "Safety Team", url: "https://hooks.example.org/x" }]);
  });

  it("delivers to the church webhook a manifest action names", async () => {
    expect(await controller().triggerWebhook(req({ body }), res)).toEqual({ ok: true, deliveryId: "delivery1" });
    expect(mockDeliverTo).toHaveBeenCalledWith(CHURCH_ID, expect.objectContaining({ id: "wh1" }), "customization.action", expect.objectContaining({
      webhookKey: "safety-team",
      packId: "safety",
      entityType: "person",
      entityId: "p1",
      personId: "p1",
      actionLabel: "Notify Safety Team",
      triggeredBy: { userId: "user1", personId: "person1", name: "Pat Admin" }
    }));
  });

  it("refuses keys no active pack uses, callers without the action's permissions, and missing webhooks", async () => {
    expect(((await controller().triggerWebhook(req({ body: { ...body, webhookKey: "other" } }), res)) as JsonResult).status).toBe(403);
    expect(((await controller(["People__View"]).triggerWebhook(req({ body }), res)) as JsonResult).status).toBe(401);
    expect(((await controller(["Settings__Edit"]).triggerWebhook(req({ body }), res)) as JsonResult).status).toBe(401);
    repos.webhook.loadActiveByChurch.mockResolvedValue([{ id: "wh2", name: "Accounting", url: "https://x" }]);
    expect(((await controller().triggerWebhook(req({ body }), res)) as JsonResult).status).toBe(404);
    await controller().toggle("safety", req({ body: { enabled: false } }) as never, res);
    repos.webhook.loadActiveByChurch.mockResolvedValue([{ id: "wh1", name: "Safety Team", url: "https://x" }]);
    expect(((await controller().triggerWebhook(req({ body }), res)) as JsonResult).status).toBe(403);
    expect(mockDeliverTo).not.toHaveBeenCalled();
  });

  it("matches a webhook by id or by name", () => {
    expect(CustomizationController.webhookMatches({ id: "abc", name: "x" }, "abc")).toBe(true);
    expect(CustomizationController.webhookMatches({ id: "1", name: "Safety Team" }, "safety-team")).toBe(true);
    expect(CustomizationController.webhookMatches({ id: "1", name: "Safety_Team" }, "safety-team")).toBe(true);
    expect(CustomizationController.webhookMatches({ id: "1", name: "Safety" }, "safety-team")).toBe(false);
  });
});
