import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { assertContainsEqual } from "../../../../__tests__/assertHelpers.js";

mock.module("../MembershipBaseController.js", { exports: { MembershipBaseController: class {} } });
mock.module("../../helpers/index.js", { exports: { Permissions: {} } });
mock.module("../../db/index.js", { exports: { getDb: mock.fn() } });
mock.module("../../../../shared/modules/DoingModuleGateway.js", { exports: { getDoingModuleGateway: mock.fn() } });
mock.module("../../../../shared/modules/GivingModuleGateway.js", { exports: { getGivingModuleGateway: mock.fn() } });
mock.module("@churchapps/apihelper", { exports: {} });

const { staticItems } = await import("../PaletteController.js");

const keys = [
  "people", "peopleEdit", "groupsEdit", "giving", "givingView", "givingEdit", "attendance", "content", "approvals", "registrations", "sermons", "settings", "roles", "forms", "plans", "serverAdmin"
] as const;
const flags = (v: boolean) => Object.fromEntries(keys.map((k) => [k, v])) as Record<typeof keys[number], boolean>;
const none = flags(false);

describe("palette static items", () => {
  it("volunteer sees no giving, people or settings rows", () => {
    const urls = staticItems(none).map((i) => i.u);
    assert.deepEqual(urls, [
      "/", "/groups", "/groups/pending", "/groups/health", "/serving/tasks", "/serving/tasks/workflows", "/profile", "/profile/devices"
    ]);
    assert.ok(!staticItems(none).flatMap((i) => i.a || []).includes("giving"));
  });

  it("treasurer gets Donations with giving aliases", () => {
    const items = staticItems({ ...none, giving: true });
    assert.ok(items.find((i) => i.u === "/donations")?.a.includes("tithes"));
  });

  it("roles.view without settings.edit gets Roles but not Settings", () => {
    const urls = staticItems({ ...none, roles: true }).map((i) => i.u);
    assert.ok(urls.includes("/settings/roles"));
    assert.ok(!urls.includes("/settings"));
    for (const v of ["/settings", "/settings/roles", "/settings#campuses", "/mobile/checkin/labels"]) assertContainsEqual(staticItems({ ...none, settings: true }).map((i) => i.u), v);
  });

  it("content.edit gets every site and calendar sub page", () => {
    const urls = staticItems({ ...none, content: true }).map((i) => i.u);
    for (const v of [
      "/site/pages", "/site/blog", "/site/blocks", "/site/appearance", "/site/files", "/calendars/rooms", "/registrations", "/mobile/navigation"
    ]) assertContainsEqual(urls, v);
    assert.ok(staticItems({ ...none, content: true }).find((i) => i.u === "/site/blog")?.a.includes("blogs"));
  });

  it("approvals and registrations also follow their own permissions", () => {
    const urls = (c: Partial<typeof none>) => staticItems({ ...none, ...c }).map((i) => i.u);
    assert.ok(urls({ approvals: true }).includes("/calendars/approvals"));
    assert.ok(!urls({ approvals: true }).includes("/registrations"));
    assert.ok(urls({ registrations: true }).includes("/registrations"));
    assert.ok(!urls({ registrations: true }).includes("/calendars"));
  });

  it("failed donations and stripe import follow view/edit, not viewSummary", () => {
    const summary = staticItems({ ...none, giving: true }).map((i) => i.u);
    assert.ok(summary.includes("/donations/statements"));
    assert.ok(!summary.includes("/donations/failed"));
    assert.ok(staticItems({ ...none, givingView: true }).map((i) => i.u).includes("/donations/failed"));
    assert.ok(staticItems({ ...none, givingEdit: true }).map((i) => i.u).includes("/donations/stripe-import"));
  });

  it("urls are unique", () => {
    const all = flags(true);
    const urls = staticItems(all).map((i) => i.u);
    assert.equal(new Set(urls).size, urls.length);
  });

  it("#addPerson needs people.edit", () => {
    assert.equal(staticItems({ ...none, people: true }).some((i) => i.u === "#addPerson"), false);
    assert.equal(staticItems({ ...none, peopleEdit: true }).some((i) => i.u === "#addPerson"), true);
  });

  it("setup wizards follow the permissions the wizard needs", () => {
    const urls = (c: Partial<typeof none>) => staticItems({ ...none, ...c }).map((i) => i.u);
    assert.ok(!urls({}).includes("#wizard:group"));
    for (const v of ["#wizard:group", "#wizard:freeshow"]) assertContainsEqual(urls({ groupsEdit: true }), v);
    assert.ok(!urls({ groupsEdit: true }).includes("#wizard:freeplay"));
    assert.ok(urls({ groupsEdit: true, plans: true }).includes("#wizard:freeplay"));
    for (const v of ["#wizard:webpage"]) assertContainsEqual(urls({ content: true }), v);
  });

  it("setup terms from #1339 are searchable", () => {
    const items = staticItems({ ...none, settings: true, content: true });
    const aliases = (u: string) => items.find((i) => i.u === u)?.a || [];
    for (const v of ["qr", "guest"]) assertContainsEqual(aliases("/mobile/checkin#qr"), v);
    assert.ok(aliases("/mobile/checkin").includes("b1 checkin"));
    assert.ok(aliases("/site/appearance").includes("church logo"));
    assert.ok(aliases("#wizard:webpage").includes("pages"));
  });
});
