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
import { CHURCH_ID, fakeRes, req, res, testRepos, testUser, wire, type JsonResult, type TestRepos } from "../../__mocks__/CustomizationTestHarness";
import { retryOnDuplicate, withMembershipTransaction } from "../../db/transaction";

const ADMIN = ["Settings__Edit", "People__View", "People__Edit", "People__View Confidential Notes"];
const CONFIDENTIAL = "MembershipApi.People.View Confidential Notes";

// A webhook button nested in a custom view (needs Confidential Notes) and a card (needs People Edit), plus one
// on the group screen. The action itself carries no permissions, so only its containers protect it.
const pack: CustomizationManifest = {
  engine: 1,
  id: "safety",
  name: "Child Safety",
  screens: {
    "person.overview": {
      customViews: [
        {
          id: "safety",
          label: "Safety",
          permissions: [CONFIDENTIAL],
          blocks: [{ type: "card", title: "Escalation", permissions: ["MembershipApi.People.Edit"], children: [{ type: "action", label: "Escalate", action: "triggerWebhook", webhookKey: "escalate" }] }]
        }
      ]
    },
    "group.overview": { slots: { "overview.top": [{ type: "action", label: "Ping Leaders", action: "triggerWebhook", webhookKey: "ping" }] } }
  }
} as unknown as CustomizationManifest;

let repos: TestRepos;
const controller = (perms: string[] = ADMIN) => wire(new CustomizationController(), repos, testUser(perms));
const trigger = (perms: string[], body: Record<string, unknown>) => controller(perms).triggerWebhook(req({ body }), res) as Promise<JsonResult & { ok?: boolean }>;

beforeEach(async () => {
  mockDb.reset();
  mockDeliverTo.mockClear();
  repos = testRepos();
  const published = (await controller().publish(req({ body: { manifest: pack } }), res)) as JsonResult;
  expect(published.status).toBeUndefined();
  repos.webhook.loadActiveByChurch.mockResolvedValue([
    { id: "wh1", name: "Escalate", url: "https://hooks.example.org/a" },
    { id: "wh2", name: "Ping", url: "https://hooks.example.org/b" }
  ]);
});

describe("trigger-webhook", () => {
  it("lists each action with its screen's entity type and every ancestor's permissions", () => {
    expect(CustomizationController.webhookActions(pack).map(({ action, entityType, permissions }) => ({ key: action.webhookKey, entityType, permissions: [...permissions].sort() }))).toEqual([
      { key: "escalate", entityType: "person", permissions: [CONFIDENTIAL, "MembershipApi.People.Edit"].sort() },
      { key: "ping", entityType: "group", permissions: [] }
    ]);
  });

  it("requires every ancestor container's permissions, not just the action's", async () => {
    const body = { webhookKey: "escalate", entityType: "person", entityId: "p1" };
    expect((await trigger(["People__View", "People__Edit"], body)).status).toBe(401);
    expect((await trigger(["People__View", "People__View Confidential Notes"], body)).status).toBe(401);
    expect(mockDeliverTo).not.toHaveBeenCalled();
    expect(await trigger(["People__View", "People__Edit", "People__View Confidential Notes"], body)).toEqual({ ok: true, deliveryId: "delivery1" });
  });

  it("only fires on the entity type of the action's screen", async () => {
    expect((await trigger(ADMIN, { webhookKey: "ping", entityType: "person", entityId: "p1" })).status).toBe(403);
    expect((await trigger(ADMIN, { webhookKey: "escalate", entityType: "group", entityId: "g1" })).status).toBe(403);
    expect(mockDeliverTo).not.toHaveBeenCalled();
    expect(await trigger(ADMIN, { webhookKey: "ping", entityType: "group", entityId: "g1" })).toEqual({ ok: true, deliveryId: "delivery1" });
  });

  it("sends the manifest's label, never the client's", async () => {
    await trigger(ADMIN, { webhookKey: "escalate", entityType: "person", entityId: "p1", actionLabel: "Wire $10,000 now" });
    expect(mockDeliverTo).toHaveBeenCalledWith(CHURCH_ID, expect.objectContaining({ id: "wh1" }), "customization.action", expect.objectContaining({ actionLabel: "Escalate", personId: "p1" }));
  });

  it("rejects a malformed entityId and a person not in the caller's church", async () => {
    expect((await trigger(ADMIN, { webhookKey: "escalate", entityType: "person", entityId: "../p1" })).status).toBe(400);
    expect((await trigger(ADMIN, { webhookKey: "escalate", entityType: "person", entityId: "x".repeat(37) })).status).toBe(400);
    expect((await trigger(ADMIN, { webhookKey: "escalate", entityType: "person", entityId: "missing" })).status).toBe(404);
    expect(repos.person.load).toHaveBeenCalledWith(CHURCH_ID, "missing");
    expect(mockDeliverTo).not.toHaveBeenCalled();
  });
});

describe("GET /active caching and deploy safety", () => {
  it("sends a weak ETag with Cache-Control and answers a matching If-None-Match with a bodiless 304", async () => {
    const first = fakeRes();
    const body = await controller(["People__View"]).getActive(req(), first as never);
    expect(body).toMatchObject({ packs: [expect.objectContaining({ packId: "safety" })] });
    expect(first.headers.ETag).toMatch(/^W\/".+"$/);
    expect(first.headers["Cache-Control"]).toBe("private, no-cache");

    const again = fakeRes();
    expect(await controller(["People__View"]).getActive(req({ headers: { "if-none-match": first.headers.ETag } }), again as never)).toBeUndefined();
    expect(again.state).toEqual({ status: 304, ended: true });

    await controller().publish(req({ body: { manifest: { ...pack, name: "Renamed" } } }), res);
    const changed = fakeRes();
    expect(await controller(["People__View"]).getActive(req({ headers: { "if-none-match": first.headers.ETag } }), changed as never)).toMatchObject({ packs: [expect.objectContaining({ name: "Renamed" })] });
    expect(changed.headers.ETag).not.toBe(first.headers.ETag);
    expect(changed.state.ended).toBe(false);
  });

  it("returns an empty customization when the tables don't exist yet (code deployed before the migration)", async () => {
    jest.spyOn(repos.churchCustomization, "loadActivePublished").mockRejectedValue(Object.assign(new Error("Table 'membership.churchCustomizations' doesn't exist"), { code: "ER_NO_SUCH_TABLE", errno: 1146 }));
    expect(await controller().getActive(req(), fakeRes() as never)).toEqual({ packs: [], merged: { packIds: [], allowedHosts: [], objects: {}, screens: {}, tables: {} } });
  });

  it("still surfaces other database errors", async () => {
    jest.spyOn(repos.churchCustomization, "loadActivePublished").mockRejectedValue(Object.assign(new Error("boom"), { code: "ER_LOCK_DEADLOCK" }));
    await expect(controller().getActive(req(), fakeRes() as never)).rejects.toThrow("boom");
  });
});

describe("history, sort and transactions", () => {
  it("pages history (default 50, max 100) and validates limit/offset", async () => {
    for (let i = 0; i < 3; i++) await controller().publish(req({ body: { manifest: pack } }), res);
    const versions = async (query: Record<string, string>) => ((await controller().getHistory("safety", req({ query }), res)) as { version: number }[]).map((r) => r.version);
    expect(await versions({})).toEqual([4, 3, 2, 1]);
    expect(await versions({ limit: "2" })).toEqual([4, 3]);
    expect(await versions({ limit: "2", offset: "2" })).toEqual([2, 1]);
    expect(await versions({ limit: "500" })).toHaveLength(4);
    const loadHistory = jest.spyOn(repos.churchCustomization, "loadHistory");
    await versions({ limit: "500" });
    expect(loadHistory).toHaveBeenCalledWith(CHURCH_ID, "safety", 100, 0);
    expect(((await controller().getHistory("safety", req({ query: { limit: "0" } }), res)) as JsonResult).status).toBe(400);
    expect(((await controller().getHistory("safety", req({ query: { offset: "-1" } }), res)) as JsonResult).status).toBe(400);
  });

  it("rejects a non-integer sort on publish", async () => {
    expect(((await controller().publish(req({ body: { manifest: pack, sort: 1.5 } }), res)) as JsonResult).status).toBe(400);
    expect(((await controller().publish(req({ body: { manifest: pack, sort: "2" } }), res)) as JsonResult).status).toBe(400);
  });

  it("publishes, toggles, reorders, rolls back and deletes inside a transaction", async () => {
    mockDb.transactions = 0;
    await controller().publish(req({ body: { manifest: pack } }), res);
    await controller().toggle("safety", req({ body: { enabled: false } }) as never, res);
    await controller().reorder(req({ body: { packIds: ["safety"] } }), res);
    await controller().rollback("safety", "1", req(), res);
    await controller().deletePack("safety", req(), res);
    expect(mockDb.transactions).toBe(5);
  });

  it("rolls a failed attempt back and retries a version collision", async () => {
    let attempts = 0;
    const row = await retryOnDuplicate(() => withMembershipTransaction(async () => {
      attempts++;
      await mockDb.insertInto("churchCustomizations").values({ id: `try${attempts}`, churchId: CHURCH_ID, packId: "race", version: 1 }).execute();
      if (attempts === 1) {
        // A concurrent publish took version 1 between our read and our insert.
        throw Object.assign(new Error("Duplicate entry"), { code: "ER_DUP_ENTRY", errno: 1062 });
      }
      return attempts;
    }));
    expect(row).toBe(2);
    expect(mockDb.rows("churchCustomizations").filter((r) => r.packId === "race").map((r) => r.id)).toEqual(["try2"]);
  });

  it("reorder reads pack metadata once instead of each pack's full row", async () => {
    await controller().publish(req({ body: { manifest: { ...pack, id: "two", name: "Two" } } }), res);
    mockDb.log = [];
    await repos.churchCustomization.reorder(CHURCH_ID, ["two", "safety"]);
    expect(mockDb.log.filter((q) => q.kind === "select")).toHaveLength(1);
    expect((await repos.churchCustomization.loadLatestPerPack(CHURCH_ID)).map((r) => r.packId)).toEqual(["two", "safety"]);
  });
});
