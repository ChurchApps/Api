/** A manifest build starts its independent reads and lookups together, and the manifest does not depend on their order. */
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import type { Repos } from "../../repositories/Repos.js";

// Steps named in `held` wait until open(); the rest answer at once.
let started: string[] = [];
let held: string[] = [];
let open: () => void;
let gate: Promise<void>;
const step = async <T>(name: string, value: T): Promise<T> => {
  started.push(name);
  if (held.includes(name)) await gate;
  return value;
};
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };

mock.module("@churchapps/content-providers", {
  exports: {
    setProviderSecret: (): void => undefined,
    getProviderConfig: (): null => null,
    getProvider: () => ({ requiresAuth: true, getPlaylist: () => step("listing", [{ id: "F1", url: "https://listing.example.com/1.mp4" }]) }),
    DEFAULT_MANIFEST_INDEX_URL: undefined,
    fetchProviderConfig: undefined,
    navigateToPath: undefined,
    TokenHelper: undefined
  }
});
mock.module("../../../../shared/modules/index.js", { exports: { getMembershipModuleGateway: () => ({ loadChurch: () => step("timeZone", { timeZone: "America/Chicago" }) }) } });

const { ScreenManifestHelper } = await import("../ScreenManifestHelper.js");
const { ProviderAuthHelper } = await import("../ProviderAuthHelper.js");

const same = <T>(_c: string, d: T) => d;
const item = { id: "i1", fileId: "F1", title: "Loop", providerId: "onedrive", providerPath: "/", mediaType: "video", seconds: 8 };
const repos = {
  screenGroup: { load: () => step("group", { id: "G", name: "Lobby", defaultPlaylistId: "DEF" }), convertToModel: same },
  playlist: { load: (_c: string, id: string) => step("playlist:" + id, { id, name: id, items: [item] }), convertToModel: same },
  scheduleEntry: { loadByScreenGroupId: () => step("entries", [{ id: "A", targetType: "playlist", targetId: "P1", start: "2026-10-19T08:00:00", end: "2026-10-19T12:00:00", endBehavior: "loop", enabled: true }]), convertAllToModel: same }
} as unknown as Repos;
const build = () => ScreenManifestHelper.build(repos, "CHU1", "G", new Date("2026-10-19T12:00:00Z"));

describe("ScreenManifestHelper.build reads", () => {
  const realFetch = global.fetch;
  beforeEach(() => {
    started = [];
    held = [];
    gate = new Promise((r) => { open = r; });
    mock.method(ProviderAuthHelper, "getAuth", async () => ({ access_token: "tok" }));
    global.fetch = (() => step("link", new Response(null, { status: 302, headers: { location: "https://signed.example.com/1" } }))) as typeof fetch;
  });
  afterEach(() => { global.fetch = realFetch; });

  for (const [title, names] of [
    ["the group, time zone and schedule", ["group", "timeZone", "entries"]],
    ["the default playlist and the scheduled one", ["playlist:DEF", "playlist:P1"]],
    ["a file's folder listing and its link", ["listing", "link"]]
  ] as [string, string[]][]) {
    it(`loads ${title} together`, async () => {
      held = names;
      const pending = build();
      await settle();
      const waiting = names.filter((n) => started.includes(n));
      open();
      await pending;
      assert.deepEqual(waiting, names);
    });
  }

  it("builds the same manifest whichever finishes first", async () => {
    const expected = await build();
    assert.equal(expected.fallbackTitle, "DEF");
    assert.deepEqual([expected.fallback, expected.occurrences[0].items].map((l) => l.map((i) => i.url)), [["https://signed.example.com/1"], ["https://signed.example.com/1"]]);
    held = ["listing", "group"];
    const pending = build();
    await settle();
    open();
    assert.deepEqual(await pending, expected);
  });
});
