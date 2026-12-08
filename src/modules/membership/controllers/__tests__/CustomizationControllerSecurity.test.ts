import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type { CustomizationManifest } from "@churchapps/customizations";
import { assertCalledWith, callArgs, objectContains } from "../../../../__tests__/assertHelpers.js";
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
const { CHURCH_ID, fakeRes, req, res, testRepos, testUser, wire } = await import("../../__mocks__/CustomizationTestHarness.js");
const { retryOnDuplicate, withMembershipTransaction } = await import("../../db/transaction.js");

// toMatchObject({ packs: [expect.objectContaining(expected)] }): exactly one pack, containing `expected`.
function assertSinglePackContaining(body: unknown, expected: object) {
  const packs = (body as { packs?: unknown[] })?.packs;
  assert.ok(Array.isArray(packs) && packs.length === 1 && objectContains(packs[0], expected), `expected one pack containing ${JSON.stringify(expected)}, got ${JSON.stringify(body)}`);
}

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
  mockDeliverTo.mock.resetCalls();
  repos = testRepos();
  const published = (await controller().publish(req({ body: { manifest: pack } }), res)) as JsonResult;
  assert.equal(published.status, undefined);
  repos.webhook.loadActiveByChurch.mock.mockImplementation(async () => [
    { id: "wh1", name: "Escalate", url: "https://hooks.example.org/a" },
    { id: "wh2", name: "Ping", url: "https://hooks.example.org/b" }
  ]);
});

describe("trigger-webhook", () => {
  it("lists each action with its screen's entity type and every ancestor's permissions", () => {
    assert.deepEqual(CustomizationController.webhookActions(pack).map(({ action, entityType, permissions }) => ({ key: action.webhookKey, entityType, permissions: [...permissions].sort() })), [
      { key: "escalate", entityType: "person", permissions: [CONFIDENTIAL, "MembershipApi.People.Edit"].sort() },
      { key: "ping", entityType: "group", permissions: [] }
    ]);
  });

  it("requires every ancestor container's permissions, not just the action's", async () => {
    const body = { webhookKey: "escalate", entityType: "person", entityId: "p1" };
    assert.equal((await trigger(["People__View", "People__Edit"], body)).status, 401);
    assert.equal((await trigger(["People__View", "People__View Confidential Notes"], body)).status, 401);
    assert.equal(mockDeliverTo.mock.callCount(), 0);
    assert.deepEqual(await trigger(["People__View", "People__Edit", "People__View Confidential Notes"], body), { ok: true, deliveryId: "delivery1" });
  });

  it("only fires on the entity type of the action's screen", async () => {
    assert.equal((await trigger(ADMIN, { webhookKey: "ping", entityType: "person", entityId: "p1" })).status, 403);
    assert.equal((await trigger(ADMIN, { webhookKey: "escalate", entityType: "group", entityId: "g1" })).status, 403);
    assert.equal(mockDeliverTo.mock.callCount(), 0);
    assert.deepEqual(await trigger(ADMIN, { webhookKey: "ping", entityType: "group", entityId: "g1" }), { ok: true, deliveryId: "delivery1" });
  });

  it("sends the manifest's label, never the client's", async () => {
    await trigger(ADMIN, { webhookKey: "escalate", entityType: "person", entityId: "p1", actionLabel: "Wire $10,000 now" });
    assert.ok(callArgs(mockDeliverTo).some(a => a.length === 4 && a[0] === CHURCH_ID && objectContains(a[1], { id: "wh1" }) && a[2] === "customization.action" && objectContains(a[3], { actionLabel: "Escalate", personId: "p1" })));
  });

  it("rejects a malformed entityId and a person not in the caller's church", async () => {
    assert.equal((await trigger(ADMIN, { webhookKey: "escalate", entityType: "person", entityId: "../p1" })).status, 400);
    assert.equal((await trigger(ADMIN, { webhookKey: "escalate", entityType: "person", entityId: "x".repeat(37) })).status, 400);
    assert.equal((await trigger(ADMIN, { webhookKey: "escalate", entityType: "person", entityId: "missing" })).status, 404);
    assertCalledWith(repos.person.load, CHURCH_ID, "missing");
    assert.equal(mockDeliverTo.mock.callCount(), 0);
  });
});

describe("GET /active caching and deploy safety", () => {
  it("sends a weak ETag with Cache-Control and answers a matching If-None-Match with a bodiless 304", async () => {
    const first = fakeRes();
    const body = await controller(["People__View"]).getActive(req(), first as never);
    assertSinglePackContaining(body, { packId: "safety" });
    assert.match(first.headers.ETag, /^W\/".+"$/);
    assert.equal(first.headers["Cache-Control"], "private, no-cache");

    const again = fakeRes();
    assert.equal(await controller(["People__View"]).getActive(req({ headers: { "if-none-match": first.headers.ETag } }), again as never), undefined);
    assert.deepEqual(again.state, { status: 304, ended: true });

    await controller().publish(req({ body: { manifest: { ...pack, name: "Renamed" } } }), res);
    const changed = fakeRes();
    assertSinglePackContaining(await controller(["People__View"]).getActive(req({ headers: { "if-none-match": first.headers.ETag } }), changed as never), { name: "Renamed" });
    assert.notEqual(changed.headers.ETag, first.headers.ETag);
    assert.equal(changed.state.ended, false);
  });

  it("returns an empty customization when the tables don't exist yet (code deployed before the migration)", async () => {
    mock.method(repos.churchCustomization, "loadActivePublished", async () => { throw Object.assign(new Error("Table 'membership.churchCustomizations' doesn't exist"), { code: "ER_NO_SUCH_TABLE", errno: 1146 }); });
    assert.deepEqual(await controller().getActive(req(), fakeRes() as never), { packs: [], merged: { packIds: [], allowedHosts: [], objects: {}, screens: {}, tables: {} } });
  });

  it("still surfaces other database errors", async () => {
    mock.method(repos.churchCustomization, "loadActivePublished", async () => { throw Object.assign(new Error("boom"), { code: "ER_LOCK_DEADLOCK" }); });
    await assert.rejects(controller().getActive(req(), fakeRes() as never), { message: /boom/ });
  });
});

describe("history, sort and transactions", () => {
  it("pages history (default 50, max 100) and validates limit/offset", async () => {
    for (let i = 0; i < 3; i++) await controller().publish(req({ body: { manifest: pack } }), res);
    const versions = async (query: Record<string, string>) => ((await controller().getHistory("safety", req({ query }), res)) as { version: number }[]).map((r) => r.version);
    assert.deepEqual(await versions({}), [4, 3, 2, 1]);
    assert.deepEqual(await versions({ limit: "2" }), [4, 3]);
    assert.deepEqual(await versions({ limit: "2", offset: "2" }), [2, 1]);
    assert.equal((await versions({ limit: "500" })).length, 4);
    const loadHistory = mock.method(repos.churchCustomization, "loadHistory");
    await versions({ limit: "500" });
    assertCalledWith(loadHistory, CHURCH_ID, "safety", 100, 0);
    assert.equal(((await controller().getHistory("safety", req({ query: { limit: "0" } }), res)) as JsonResult).status, 400);
    assert.equal(((await controller().getHistory("safety", req({ query: { offset: "-1" } }), res)) as JsonResult).status, 400);
  });

  it("rejects a non-integer sort on publish", async () => {
    assert.equal(((await controller().publish(req({ body: { manifest: pack, sort: 1.5 } }), res)) as JsonResult).status, 400);
    assert.equal(((await controller().publish(req({ body: { manifest: pack, sort: "2" } }), res)) as JsonResult).status, 400);
  });

  it("publishes, toggles, reorders, rolls back and deletes inside a transaction", async () => {
    mockDb.transactions = 0;
    await controller().publish(req({ body: { manifest: pack } }), res);
    await controller().toggle("safety", req({ body: { enabled: false } }) as never, res);
    await controller().reorder(req({ body: { packIds: ["safety"] } }), res);
    await controller().rollback("safety", "1", req(), res);
    await controller().deletePack("safety", req(), res);
    assert.equal(mockDb.transactions, 5);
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
    assert.equal(row, 2);
    assert.deepEqual(mockDb.rows("churchCustomizations").filter((r) => r.packId === "race").map((r) => r.id), ["try2"]);
  });

  it("reorder reads pack metadata once instead of each pack's full row", async () => {
    await controller().publish(req({ body: { manifest: { ...pack, id: "two", name: "Two" } } }), res);
    mockDb.log = [];
    await repos.churchCustomization.reorder(CHURCH_ID, ["two", "safety"]);
    assert.equal(mockDb.log.filter((q) => q.kind === "select").length, 1);
    assert.deepEqual((await repos.churchCustomization.loadLatestPerPack(CHURCH_ID)).map((r) => r.packId), ["two", "safety"]);
  });
});
