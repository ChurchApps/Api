/** Tests the FreePlay screen manifest build: same manifest, one provider-auth lookup per provider instead of one per file. */
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock, type Mock } from "node:test";
import type { Repos } from "../../repositories/Repos.js";
import type { Playlist, PlaylistItem } from "../../models/index.js";
import { assertCalledWith, assertObjectContains } from "../../../../__tests__/assertHelpers.js";

mock.module("@churchapps/content-providers", {
  exports: {
    setProviderSecret: (): void => undefined,
    getProviderConfig: (): null => null,
    getProvider: (id: string) => (id === "googledrive" ? { requiresAuth: true } : id === "publicfeed" ? { requiresAuth: false, getPlaylist: async (): Promise<never[]> => [] } : null),
    // Other names the loaded files import (Jest left them undefined).
    DEFAULT_MANIFEST_INDEX_URL: undefined,
    fetchProviderConfig: undefined,
    navigateToPath: undefined,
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
const { ProviderAuthHelper } = await import("../ProviderAuthHelper.js");

// Test doubles implement only the repo methods a test reads, with loose return shapes.
type FakeRepos = { [K in keyof Repos]?: { [M in keyof Repos[K]]?: Repos[K][M] extends (...args: infer A) => unknown ? (...args: A) => unknown : Repos[K][M] } };
const asRepos = (fake: FakeRepos) => fake as Repos;

const driveItems = (prefix: string, n: number): PlaylistItem[] =>
  Array.from({ length: n }, (_, i) => ({ id: `${prefix}${i}`, fileId: `${prefix}F${i}`, title: `${prefix} ${i}`, providerId: "googledrive", providerPath: "/", mediaType: "image", seconds: 8 }));

const playlists: Record<string, Playlist> = {
  DEF: { id: "DEF", name: "Lobby loop", items: driveItems("d", 4) },
  P1: { id: "P1", name: "Morning", items: [...driveItems("m", 3), { id: "u1", title: "Logo", url: "https://cdn.example.com/logo.png", seconds: 5 }] },
  P2: { id: "P2", name: "Evening", items: driveItems("e", 2) }
};

const entries = [
  { id: "A", screenGroupId: "G", targetType: "playlist", targetId: "P1", start: "2026-10-19T08:00:00", end: "2026-10-19T12:00:00", endBehavior: "loop", enabled: true },
  { id: "B", screenGroupId: "G", targetType: "playlist", targetId: "P2", start: "2026-10-19T18:00:00", end: "2026-10-19T20:00:00", endBehavior: "fallback", enabled: true }
];

const repos = asRepos({
  screenGroup: { load: async () => ({ id: "G", name: "Lobby", defaultPlaylistId: "DEF" }), convertToModel: <T>(_c: string, d: T) => d },
  playlist: { load: async (_c: string, id: string) => playlists[id], convertToModel: <T>(_c: string, d: T) => d },
  scheduleEntry: { loadByScreenGroupId: async () => entries, convertAllToModel: <T>(_c: string, d: T) => d }
});

const now = new Date("2026-10-19T12:00:00Z");

describe("ScreenManifestHelper.build", () => {
  let getAuth: Mock<typeof ProviderAuthHelper.getAuth>;
  beforeEach(() => {
    getAuth = mock.method(ProviderAuthHelper, "getAuth", async () => {
      await new Promise((r) => setTimeout(r, 1));
      return { access_token: "tok", refresh_token: "", token_type: "Bearer", created_at: 0, expires_in: 3600, scope: "" };
    });
  });
  afterEach(() => getAuth.mock.restore());

  it("builds the fallback and every occurrence with items in playlist order", async () => {
    const manifest = await ScreenManifestHelper.build(repos, "CHU1", "G", now);
    assert.equal(manifest.screenGroupName, "Lobby");
    assert.equal(manifest.fallbackTitle, "Lobby loop");
    assert.deepEqual(manifest.fallback.map((i) => i.title), ["d 0", "d 1", "d 2", "d 3"]);
    assertObjectContains(manifest.fallback[0], {
      url: "https://www.googleapis.com/drive/v3/files/dF0?alt=media",
      headers: { Authorization: "Bearer tok" },
      mediaType: "image",
      seconds: 8,
      resolve: "url",
      providerId: "googledrive",
      fileId: "dF0"
    });
    const morning = manifest.occurrences.find((o) => o.title === "Morning");
    const evening = manifest.occurrences.find((o) => o.title === "Evening");
    assert.deepEqual(morning.items.map((i) => i.title), ["m 0", "m 1", "m 2", "Logo"]);
    assertObjectContains(morning.items[3], { url: "https://cdn.example.com/logo.png", headers: undefined, seconds: 5 });
    assert.deepEqual(evening.items.map((i) => i.fileId), ["eF0", "eF1"]);
    assert.deepEqual(manifest.occurrences.map((o) => o.start), [...manifest.occurrences.map((o) => o.start)].sort());
  });

  it("returns the same manifest (rev included) on a rebuild", async () => {
    const a = await ScreenManifestHelper.build(repos, "CHU1", "G", now);
    const b = await ScreenManifestHelper.build(repos, "CHU1", "G", now);
    assert.deepEqual(b, a);
  });

  it("looks up a provider's auth once per build, not once per file", async () => {
    await ScreenManifestHelper.build(repos, "CHU1", "G", now);
    assert.equal(getAuth.mock.callCount(), 1);
    assertCalledWith(getAuth, repos, "CHU1", null, "googledrive");
  });
});

describe("ScreenManifestHelper.configHash", () => {
  let getAuth: Mock<typeof ProviderAuthHelper.getAuth>;
  beforeEach(() => {
    getAuth = mock.method(ProviderAuthHelper, "getAuth", async () => {
      throw new Error("configHash must not call provider auth");
    });
  });
  afterEach(() => getAuth.mock.restore());

  it("is deterministic and makes zero 3rd-party provider auth calls", async () => {
    const a = await ScreenManifestHelper.configHash(repos, "CHU1", "G");
    const b = await ScreenManifestHelper.configHash(repos, "CHU1", "G");
    assert.equal(a, b);
    assert.notEqual(a, "empty");
    assert.equal(getAuth.mock.callCount(), 0);
  });

  it("changes when group, schedule entry, playlist, or scheduled plan changes", async () => {
    const base = await ScreenManifestHelper.configHash(repos, "CHU1", "G");

    const renamedGroup = asRepos({
      screenGroup: { load: async () => ({ id: "G", name: "Main Lobby", defaultPlaylistId: "DEF" }), convertToModel: <T>(_c: string, d: T) => d },
      playlist: { load: async (_c: string, id: string) => playlists[id], convertToModel: <T>(_c: string, d: T) => d },
      scheduleEntry: { loadByScreenGroupId: async () => entries, convertAllToModel: <T>(_c: string, d: T) => d }
    });
    assert.notEqual(await ScreenManifestHelper.configHash(renamedGroup, "CHU1", "G"), base);

    const editedEntry = asRepos({
      screenGroup: { load: async () => ({ id: "G", name: "Lobby", defaultPlaylistId: "DEF" }), convertToModel: <T>(_c: string, d: T) => d },
      playlist: { load: async (_c: string, id: string) => playlists[id], convertToModel: <T>(_c: string, d: T) => d },
      scheduleEntry: { loadByScreenGroupId: async () => [{ ...entries[0], end: "2026-10-19T13:00:00" }, entries[1]], convertAllToModel: <T>(_c: string, d: T) => d }
    });
    assert.notEqual(await ScreenManifestHelper.configHash(editedEntry, "CHU1", "G"), base);

    const editedPlaylist = asRepos({
      screenGroup: { load: async () => ({ id: "G", name: "Lobby", defaultPlaylistId: "DEF" }), convertToModel: <T>(_c: string, d: T) => d },
      playlist: { load: async (_c: string, id: string) => (id === "P1" ? { ...playlists[id], items: playlists[id].items.slice(0, 1) } : playlists[id]), convertToModel: <T>(_c: string, d: T) => d },
      scheduleEntry: { loadByScreenGroupId: async () => entries, convertAllToModel: <T>(_c: string, d: T) => d }
    });
    assert.notEqual(await ScreenManifestHelper.configHash(editedPlaylist, "CHU1", "G"), base);

    const planRepos = (label: string) => asRepos({
      screenGroup: { load: async () => ({ id: "G", name: "Lobby", defaultPlaylistId: null }), convertToModel: <T>(_c: string, d: T) => d },
      playlist: { load: async () => null, convertToModel: <T>(_c: string, d: T) => d },
      scheduleEntry: { loadByScreenGroupId: async () => [{ id: "E1", screenGroupId: "G", targetType: "planType", targetId: "PT1", start: "2026-10-19T09:00:00", end: "2026-10-19T10:00:00", endBehavior: "teacherPaced", enabled: true }], convertAllToModel: <T>(_c: string, d: T) => d },
      planType: { load: async () => ({ id: "PT1", name: "Kids", ministryId: "M1" }) },
      plan: { loadCurrentByPlanTypeId: async () => ({ id: "PL1", churchId: "CHU1", serviceDate: new Date("2026-10-25") }) },
      planItem: { loadForPlan: async () => [{ id: "PI1", sort: 1, label }] }
    });
    assert.notEqual(
      await ScreenManifestHelper.configHash(planRepos("Intro"), "CHU1", "G"),
      await ScreenManifestHelper.configHash(planRepos("Intro Updated"), "CHU1", "G")
    );
    assert.equal(getAuth.mock.callCount(), 0);
  });

  it("returns empty when the screen group no longer exists", async () => {
    const missingGroup = asRepos({ screenGroup: { load: async () => null, convertToModel: <T>(_c: string, d: T) => d } });
    assert.equal(await ScreenManifestHelper.configHash(missingGroup, "CHU1", "G"), "empty");
  });

  it("reports hasProviderFolder only for enabled providerFolder entries and busts hash on syncRequestedAt", async () => {
    const baseState = await ScreenManifestHelper.configState(repos, "CHU1", "G");
    assert.equal(baseState.hasProviderFolder, false);

    const withSyncNow = await ScreenManifestHelper.configState(repos, "CHU1", "G", "2026-10-19T12:05:00.000Z");
    assert.notEqual(withSyncNow.configHash, baseState.configHash);

    const folderRepos = (enabled: boolean) => asRepos({
      screenGroup: { load: async () => ({ id: "G", name: "Lobby", defaultPlaylistId: null }), convertToModel: <T>(_c: string, d: T) => d },
      playlist: { load: async () => null, convertToModel: <T>(_c: string, d: T) => d },
      scheduleEntry: {
        loadByScreenGroupId: async () => [{ id: "F1", screenGroupId: "G", targetType: "providerFolder", providerId: "dropbox", providerPath: "/Lobby", start: "2026-10-19T08:00:00", end: "2026-10-19T18:00:00", endBehavior: "loop", enabled }],
        convertAllToModel: <T>(_c: string, d: T) => d
      }
    });
    assert.equal((await ScreenManifestHelper.configState(folderRepos(true), "CHU1", "G")).hasProviderFolder, true);
    assert.equal((await ScreenManifestHelper.configState(folderRepos(false), "CHU1", "G")).hasProviderFolder, false);
  });
});
