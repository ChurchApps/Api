/** A provider that can't be reached must not look like an event with no content, or the TV deletes files it needs on Sunday. */
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import type { Repos } from "../../repositories/Repos.js";

const file = { id: "f1", title: "Slide 1", url: "https://cdn.example.com/1.png", mediaType: "image", seconds: 8 };
const listing = [{ type: "folder", id: "1", title: "Lobby slides", path: "/folders/1" }];
let getPlaylist = mock.fn(async (_path: string): Promise<unknown[] | null> => [file]);
let browse = mock.fn(async (): Promise<unknown[]> => listing);
mock.module("@churchapps/content-providers", {
  exports: {
    setProviderSecret: (): void => undefined,
    getProviderConfig: (): null => null,
    getProvider: (id: string) => (id === "signpresenter" ? { name: "SignPresenter", requiresAuth: false, browse: () => browse(), getPlaylist: (path: string) => getPlaylist(path) } : null),
    navigateToPath: undefined,
    DEFAULT_MANIFEST_INDEX_URL: undefined,
    fetchProviderConfig: undefined,
    TokenHelper: undefined
  }
});
mock.module("../../../../shared/modules/index.js", { exports: { getMembershipModuleGateway: () => ({ loadChurch: async () => ({ timeZone: "America/Chicago" }), loadGroup: async (): Promise<null> => null }) } });

const { ScreenManifestHelper } = await import("../ScreenManifestHelper.js");

// Test doubles implement only the repo methods a test reads, with loose return shapes.
type FakeRepos = { [K in keyof Repos]?: { [M in keyof Repos[K]]?: Repos[K][M] extends (...args: infer A) => unknown ? (...args: A) => unknown : Repos[K][M] } };
const asRepos = (fake: FakeRepos) => fake as Repos;
const times = { screenGroupId: "G", start: "2026-10-19T08:00:00", end: "2026-10-19T12:00:00", endBehavior: "loop", enabled: true };
const reposWith = (entry: object, more: FakeRepos = {}) => asRepos({
  screenGroup: { load: async () => ({ id: "G", name: "Lobby" }), convertToModel: <T>(_c: string, d: T) => d },
  scheduleEntry: { loadByScreenGroupId: async () => [{ id: "A", ...times, ...entry }], convertAllToModel: <T>(_c: string, d: T) => d },
  ...more
});
const folderRepos = reposWith({ targetType: "providerFolder", providerId: "signpresenter", providerPath: "/folders/1" });
const lessonRepos = reposWith({ targetType: "planType", targetId: "PT1" }, {
  planType: { load: async () => ({ id: "PT1", name: "Kids" }) },
  plan: { loadCurrentByPlanTypeId: async () => ({ id: "PL1", churchId: "CHU1", contentId: "VEN1" }) },
  planItem: { loadForPlan: async (): Promise<unknown[]> => [] }
});
const now = new Date("2026-10-19T12:00:00Z");
const build = (repos: Repos, includeUnresolved: boolean) => ScreenManifestHelper.build(repos, "CHU1", "G", now, includeUnresolved);

describe("ScreenManifestHelper when a lookup fails", () => {
  beforeEach(() => {
    getPlaylist = mock.fn(async (): Promise<unknown[] | null> => [file]);
    browse = mock.fn(async (): Promise<unknown[]> => listing);
    mock.method(console, "error", () => undefined);
  });
  afterEach(() => mock.restoreAll());

  it("marks the event unresolved for a TV that asks, and leaves it out but says so for one that doesn't", async () => {
    for (const fail of [async (): Promise<unknown[]> => { throw new Error("down"); }, async (): Promise<null> => null]) {
      getPlaylist = mock.fn(fail);
      browse = mock.fn(async (): Promise<unknown[]> => []);
      const asked = await build(folderRepos, true);
      assert.equal(asked.occurrences.length, 1);
      assert.equal(asked.occurrences[0].unresolved, true);
      assert.deepEqual(asked.occurrences[0].items, []);
      assert.equal(asked.occurrences[0].source, "providerFolder:signpresenter:/folders/1");
      const older = await build(folderRepos, false);
      assert.deepEqual(older.occurrences, []);
      assert.equal(older.incomplete, true);
    }
  });

  it("treats a folder the provider still lists, but with nothing in it, as emptied", async () => {
    getPlaylist = mock.fn(async (): Promise<null> => null);
    const manifest = await build(folderRepos, true);
    assert.deepEqual(manifest.occurrences, []);
    assert.equal(manifest.incomplete, undefined);
  });

  it("doesn't flag a normal event", async () => {
    const manifest = await build(folderRepos, true);
    assert.equal(manifest.occurrences[0].items.length, 1);
    assert.equal(manifest.occurrences[0].unresolved, undefined);
    assert.equal(manifest.incomplete, undefined);
  });

  it("flags a lesson when lessons.church fails, but not when the venue is gone", async () => {
    let status = 500;
    mock.method(globalThis, "fetch", async () => new Response("{}", { status }));
    const down = await build(lessonRepos, true);
    assert.equal(down.occurrences[0].unresolved, true);
    assert.equal(down.occurrences[0].source, "planType:PT1:PL1");
    status = 404;
    assert.equal((await build(lessonRepos, true)).incomplete, undefined);
  });

  it("gives a replaced lessons.church file a new version and the same cacheKey", async () => {
    let dt = 1;
    mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({ sections: [{ name: "Open", actions: [{ actionType: "play", files: [{ name: "Intro", url: `https://content.lessons.church/files/intro.mp4?dt=${dt}` }] }] }] })));
    const before = (await build(lessonRepos, true)).occurrences[0].items[0];
    dt = 2;
    const after = (await build(lessonRepos, true)).occurrences[0].items[0];
    assert.equal(before.version, "1");
    assert.equal(after.version, "2");
    assert.equal(after.cacheKey, before.cacheKey);
  });
});
