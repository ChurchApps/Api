/** Tests a FreePlay screen scheduled to a plan type whose current plan is a GO Curriculum link, plain or customized (#1310). */

import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import type { ContentProviderAuthData } from "@churchapps/content-providers";
import type { Repos } from "../../repositories/Repos.js";
import type { ContentProviderAuth, PlanItem } from "../../models/index.js";
import { assertCalledWith, assertObjectContains } from "../../../../__tests__/assertHelpers.js";

const goFiles = (path: string) => [
  { id: "g1", title: "Elijah video", mediaType: "video", url: `https://go.example.com${path}/v1.mp4?sig=abc` },
  { id: "g2", title: "Big Bible Story", mediaType: "video", url: `https://go.example.com${path}/v2.mp4?sig=abc`, seconds: 300 }
];
const goPlaylist = mock.fn(async (path: string, auth: ContentProviderAuthData | null) => (auth ? goFiles(path).slice(0, 1) : null));
// GO's instructions are one play action per playlist file, each wrapping that file.
const goInstructions = mock.fn(async (path: string, auth: ContentProviderAuthData | null) => (auth ? {
  name: "Elijah",
  items: goFiles(path).map((f) => ({ id: f.id + "-action", itemType: "action", label: f.title, children: [{ id: f.id, itemType: "file", label: f.title, downloadUrl: f.url, mediaType: f.mediaType, seconds: f.seconds }] }))
} : null));

const { navigateToPath } = await import("@churchapps/content-providers");
mock.module("@churchapps/content-providers", {
  exports: {
    setProviderSecret: (): void => undefined,
    getProviderConfig: (): null => null,
    TokenHelper: class { isTokenExpired() { return false; } },
    getProvider: (id: string) => (id === "gocurriculum" ? { requiresAuth: true, getPlaylist: goPlaylist, getInstructions: goInstructions } : null),
    navigateToPath,
    // Names the loaded code imports but these tests never reach (Jest gave undefined).
    DEFAULT_MANIFEST_INDEX_URL: undefined,
    fetchProviderConfig: undefined
  }
});
mock.module("../../../../shared/modules/index.js", {
  exports: {
    getMembershipModuleGateway: () => ({
      loadChurch: async () => ({ timeZone: "America/Chicago" }),
      loadGroup: async (): Promise<null> => null
    })
  }
});

const { ScreenManifestHelper } = await import("../ScreenManifestHelper.js");
const { ProviderAuthHelper } = await import("../ProviderAuthHelper.js");

// Test doubles implement only the repo methods a test reads, with loose return shapes.
type FakeRepos = { [K in keyof Repos]?: { [M in keyof Repos[K]]?: Repos[K][M] extends (...args: infer A) => unknown ? (...args: A) => unknown : Repos[K][M] } };
const asRepos = (fake: FakeRepos) => fake as Repos;

const entries = [{ id: "A", screenGroupId: "G", targetType: "planType", targetId: "PT1", start: "2026-10-19T08:00:00", end: "2026-10-19T12:00:00", endBehavior: "loop", enabled: true }];

const repos = asRepos({
  screenGroup: { load: async () => ({ id: "G", name: "Kids Room" }), convertToModel: <T>(_c: string, d: T) => d },
  scheduleEntry: { loadByScreenGroupId: async () => entries, convertAllToModel: <T>(_c: string, d: T) => d },
  planType: { load: async () => ({ id: "PT1", name: "Elementary" }) },
  plan: { loadCurrentByPlanTypeId: async () => ({ id: "PL1", churchId: "CHU1", name: "Oct 25", providerId: "gocurriculum", providerPlanId: "/elementary/c1/l1", contentType: "provider" }) },
  planItem: { loadForPlan: async () => [] as PlanItem[] }
});

const now = new Date("2026-10-19T12:00:00Z");

describe("ScreenManifestHelper.build with a GO Curriculum plan", () => {
  let getAuth: ReturnType<typeof mock.method>;
  afterEach(() => getAuth?.mock.restore());

  it("fills the plan-type entry from the plan's provider using the church's login", async () => {
    getAuth = mock.method(ProviderAuthHelper, "getAuth", async () => ({ access_token: "tok", refresh_token: "", token_type: "Bearer", created_at: 0, expires_in: 3600, scope: "" }));
    const manifest = await ScreenManifestHelper.build(repos, "CHU1", "G", now);
    assert.equal(manifest.occurrences.length, 1);
    assert.equal(manifest.occurrences[0].items.length, 1);
    assertObjectContains(manifest.occurrences[0].items[0], { title: "Elijah video", mediaType: "video", url: "https://go.example.com/elementary/c1/l1/v1.mp4?sig=abc", providerId: "gocurriculum", fileId: "g1" });
    assertCalledWith(getAuth, repos, "CHU1", null, "gocurriculum");
  });

  it("stays empty without throwing when the church has no GO login linked", async () => {
    getAuth = mock.method(ProviderAuthHelper, "getAuth", async (): Promise<null> => null);
    const manifest = await ScreenManifestHelper.build(repos, "CHU1", "G", now);
    assert.deepEqual(manifest.occurrences, []);
  });
});

describe("ScreenManifestHelper.build with a customized GO Curriculum plan", () => {
  const lessonPath = "/elementary/c1/l1";
  const customized: PlanItem[] = [
    { id: "H1", parentId: null, sort: 1, itemType: "header", label: "Elijah vs. the Prophets of Baal" },
    { id: "I1", parentId: "H1", sort: 1, itemType: "providerPresentation", label: "Elijah video", providerId: "gocurriculum", providerPath: lessonPath, providerContentPath: "0" },
    { id: "I2", parentId: "H1", sort: 2, itemType: "providerPresentation", label: "Big Bible Story", providerId: "gocurriculum", providerPath: lessonPath, providerContentPath: "1" },
    { id: "I3", parentId: "H1", sort: 3, itemType: "providerFile", label: "ECHO MY GOD.mp4", seconds: 240, link: "https://cdn.example.com/echo.mp4" }
  ];
  const customizedRepos = asRepos({ ...repos, planItem: { loadForPlan: async () => customized.map((i) => ({ ...i })) } });
  let getAuth: ReturnType<typeof mock.method>;
  afterEach(() => getAuth?.mock.restore());

  it("plays the GO lesson items and the added item in plan order", async () => {
    getAuth = mock.method(ProviderAuthHelper, "getAuth", async () => ({ access_token: "tok", refresh_token: "", token_type: "Bearer", created_at: 0, expires_in: 3600, scope: "" }));
    const manifest = await ScreenManifestHelper.build(customizedRepos, "CHU1", "G", now);
    assert.equal(manifest.occurrences.length, 1);
    assert.deepEqual(manifest.occurrences[0].items.map((i) => i.title), ["Elijah video", "Big Bible Story", "ECHO MY GOD.mp4"]);
    assertObjectContains(manifest.occurrences[0].items[0], { url: "https://go.example.com/elementary/c1/l1/v1.mp4?sig=abc", mediaType: "video", providerId: "gocurriculum", fileId: "g1" });
    assertObjectContains(manifest.occurrences[0].items[1], { url: "https://go.example.com/elementary/c1/l1/v2.mp4?sig=abc", seconds: 300, fileId: "g2" });
    assertObjectContains(manifest.occurrences[0].items[2], { url: "https://cdn.example.com/echo.mp4" });
  });

  it("still plays the added item when the church has no GO login linked", async () => {
    getAuth = mock.method(ProviderAuthHelper, "getAuth", async (): Promise<null> => null);
    const manifest = await ScreenManifestHelper.build(customizedRepos, "CHU1", "G", now);
    assert.deepEqual(manifest.occurrences[0].items.map((i) => i.title), ["ECHO MY GOD.mp4"]);
  });
});

describe("ScreenManifestHelper.build with GO Curriculum linked to the plan type's ministry", () => {
  const lessonPath = "/elementary/c1/l1";
  // B1Admin links GO per ministry, so the church has a Children's Ministry row and no church-level row.
  const contentProviderAuth = {
    loadByMinistryAndProvider: mock.fn(async (_c: string, ministryId: string, providerId: string) => (ministryId === "MIN1" && providerId === "gocurriculum" ? { id: "CPA1", churchId: "CHU1", ministryId: "MIN1", providerId, accessToken: "tok", refreshToken: "", expiresAt: new Date(Date.now() + 3600 * 1000) } : null)),
    loadChurchLevelByProvider: mock.fn(async (): Promise<ContentProviderAuth | null> => null)
  };
  const ministryRepos = asRepos({ ...repos, contentProviderAuth, planType: { load: async () => ({ id: "PT1", name: "Elementary", ministryId: "MIN1" }) } });

  it("plays a plain GO plan with the ministry's GO login", async () => {
    const manifest = await ScreenManifestHelper.build(ministryRepos, "CHU1", "G", now);
    assert.equal(manifest.occurrences.length, 1);
    assert.deepEqual(manifest.occurrences[0].items.map((i) => i.title), ["Elijah video"]);
  });

  it("plays a customized GO plan with the ministry's GO login", async () => {
    const customized: PlanItem[] = [
      { id: "I1", parentId: null, sort: 1, itemType: "providerPresentation", label: "Elijah video", providerId: "gocurriculum", providerPath: lessonPath, providerContentPath: "0" },
      { id: "I2", parentId: null, sort: 2, itemType: "providerFile", label: "ECHO MY GOD.mp4", seconds: 240, link: "https://cdn.example.com/echo.mp4" }
    ];
    const customizedRepos = asRepos({ ...ministryRepos, planItem: { loadForPlan: async () => customized.map((i) => ({ ...i })) } });
    const manifest = await ScreenManifestHelper.build(customizedRepos, "CHU1", "G", now);
    assert.deepEqual(manifest.occurrences[0].items.map((i) => i.title), ["Elijah video", "ECHO MY GOD.mp4"]);
  });
});
