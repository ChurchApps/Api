/** Issue #1296: a stored church zone wins over the campus zone, and FreePlayAdmin reads the same zone the manifest uses. */
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type { Repos } from "../../repositories/Repos.js";
import type { Playlist } from "../../models/index.js";

mock.module("@churchapps/content-providers", {
  exports: {
    setProviderSecret: (): void => undefined,
    getProviderConfig: (): null => null,
    getProvider: (): null => null,
    // Imported by the loaded helpers but unused here (jest's auto-undefined).
    navigateToPath: undefined,
    TokenHelper: undefined,
    DEFAULT_MANIFEST_INDEX_URL: undefined,
    fetchProviderConfig: undefined
  }
});
mock.module("../../../../shared/modules/index.js", {
  exports: {
    getMembershipModuleGateway: () => ({
      loadChurch: async () => ({ id: "CHU1", name: "Church", subDomain: "church", timeZone: "America/New_York" }),
      loadCampusTimeZone: async () => "America/Chicago",
      loadGroup: async (): Promise<null> => null
    })
  }
});

const { ScreenManifestHelper } = await import("../ScreenManifestHelper.js");

// Test doubles implement only the repo methods a test reads, with loose return shapes.
type FakeRepos = { [K in keyof Repos]?: { [M in keyof Repos[K]]?: Repos[K][M] extends (...args: infer A) => unknown ? (...args: A) => unknown : Repos[K][M] } };
const asRepos = (fake: FakeRepos) => fake as Repos;

const playlists: Record<string, Playlist> = {
  DEF: { id: "DEF", name: "Default loop", items: [{ id: "d", title: "Default", url: "https://cdn.example.com/d.png", seconds: 8 }] },
  P1: { id: "P1", name: "Kids", items: [{ id: "k", title: "Kids", url: "https://cdn.example.com/k.png", seconds: 8 }] }
};

const entries = [{ id: "A", screenGroupId: "G", targetType: "playlist", targetId: "P1", start: "2026-10-19T07:58:00", end: "2026-10-19T08:09:00", endBehavior: "loop", enabled: true }];

const repos = asRepos({
  screenGroup: { load: async () => ({ id: "G", name: "Kids Room", defaultPlaylistId: "DEF" }), convertToModel: <T>(_c: string, d: T) => d },
  playlist: { load: async (_c: string, id: string) => playlists[id], convertToModel: <T>(_c: string, d: T) => d },
  scheduleEntry: { loadByScreenGroupId: async () => entries, convertAllToModel: <T>(_c: string, d: T) => d }
});

describe("ScreenManifestHelper stored church time zone", () => {
  it("exposes the zone the manifest reads blocks in", async () => {
    assert.equal(await ScreenManifestHelper.churchTimeZone("CHU1"), "America/New_York");
  });

  it("reads blocks in the stored zone, so a Central 7:58 block has already ended at 12:57Z", async () => {
    const manifest = await ScreenManifestHelper.build(repos, "CHU1", "G", new Date("2026-10-19T12:57:00Z"));
    assert.equal(manifest.timeZone, "America/New_York");
    assert.deepEqual(manifest.occurrences, []);
  });
});
