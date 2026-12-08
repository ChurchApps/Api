/** Issue 1393: a provider-folder block (e.g. a SignPresenter playlist) is titled with the folder's name, not its raw path. */
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import type { Repos } from "../../repositories/Repos.js";
import { assertCalledWith } from "../../../../__tests__/assertHelpers.js";

let browse = mock.fn();
mock.module("@churchapps/content-providers", {
  exports: {
    setProviderSecret: (): void => undefined,
    getProviderConfig: (): null => null,
    getProvider: (id: string) => (id === "signpresenter"
      ? { name: "SignPresenter", requiresAuth: false, browse: (...args: unknown[]) => browse(...args), getPlaylist: async () => [{ id: "f1", title: "Slide 1", url: "https://cdn.example.com/1.png", mediaType: "image", seconds: 8 }] }
      : null),
    // Names the loaded code imports but these tests never reach (Jest gave undefined).
    navigateToPath: undefined,
    DEFAULT_MANIFEST_INDEX_URL: undefined,
    fetchProviderConfig: undefined,
    TokenHelper: undefined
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

// Test doubles implement only the repo methods a test reads, with loose return shapes.
type FakeRepos = { [K in keyof Repos]?: { [M in keyof Repos[K]]?: Repos[K][M] extends (...args: infer A) => unknown ? (...args: A) => unknown : Repos[K][M] } };
const asRepos = (fake: FakeRepos) => fake as Repos;

const entries = [{ id: "A", screenGroupId: "G", targetType: "providerFolder", providerId: "signpresenter", providerPath: "/playlists/8383735095", start: "2026-10-19T08:00:00", end: "2026-10-19T12:00:00", endBehavior: "loop", enabled: true }];

const repos = asRepos({
  screenGroup: { load: async () => ({ id: "G", name: "Lobby" }), convertToModel: <T>(_c: string, d: T) => d },
  scheduleEntry: { loadByScreenGroupId: async () => entries, convertAllToModel: <T>(_c: string, d: T) => d }
});

const now = new Date("2026-10-19T12:00:00Z");

describe("ScreenManifestHelper provider folder title", () => {
  beforeEach(() => {
    // jest's mockReset(): a fresh mock with no implementation.
    browse = mock.fn();
    mock.method(console, "error", () => undefined);
  });
  afterEach(() => mock.restoreAll());

  it("uses the folder's name from the provider", async () => {
    browse.mock.mockImplementation(async () => [
      { type: "folder", id: "111", title: "Adults", path: "/playlists/111" },
      { type: "folder", id: "8383735095", title: "FreePlay – Elementary Opening", path: "/playlists/8383735095" }
    ]);
    const manifest = await ScreenManifestHelper.build(repos, "CHU1", "G", now);
    assert.ok(manifest.occurrences.length > 0);
    assert.deepEqual(manifest.occurrences.map((o) => o.title), manifest.occurrences.map(() => "FreePlay – Elementary Opening"));
    assertCalledWith(browse, "/playlists", null);
    assert.equal(browse.mock.callCount(), 1);
  });

  it("falls back to provider › last path segment when the lookup fails", async () => {
    browse.mock.mockImplementation(async () => { throw new Error("down"); });
    const manifest = await ScreenManifestHelper.build(repos, "CHU1", "G", now);
    assert.ok(manifest.occurrences.length > 0);
    assert.equal(manifest.occurrences[0].title, "SignPresenter › 8383735095");
  });
});
