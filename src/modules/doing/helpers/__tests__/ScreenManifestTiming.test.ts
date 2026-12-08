/** A slow FreePlay manifest build logs which provider step took the time (provider ids and counts only, never church, group, path or file). */
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock, type Mock } from "node:test";

// Recreated in beforeEach (jest's mockReset); the provider calls through this binding.
let getPlaylist = mock.fn();
mock.module("@churchapps/content-providers", {
  exports: {
    setProviderSecret: (): void => undefined,
    getProviderConfig: (): null => null,
    getProvider: (id: string) => (id === "signpresenter" ? { name: "SignPresenter", requiresAuth: false, getPlaylist: (...a: unknown[]) => getPlaylist(...a) } : null),
    // Imported by other loaded files; undefined as under jest's factory mock.
    DEFAULT_MANIFEST_INDEX_URL: undefined,
    fetchProviderConfig: undefined,
    TokenHelper: undefined,
    navigateToPath: undefined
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
import type { Repos } from "../../repositories/Repos.js";

// Test doubles implement only the repo methods a test reads, with loose return shapes.
type FakeRepos = { [K in keyof Repos]?: { [M in keyof Repos[K]]?: Repos[K][M] extends (...args: infer A) => unknown ? (...args: A) => unknown : Repos[K][M] } };
const asRepos = (fake: FakeRepos) => fake as Repos;

const entries = [{ id: "A", screenGroupId: "GRP9", targetType: "providerFolder", providerId: "signpresenter", providerPath: "/playlists/8383735095", start: "2026-10-19T08:00:00", end: "2026-10-19T12:00:00", endBehavior: "loop", enabled: true }];

const repos = asRepos({
  screenGroup: { load: async () => ({ id: "GRP9", name: "Lobby" }), convertToModel: <T>(_c: string, d: T) => d },
  scheduleEntry: { loadByScreenGroupId: async () => entries, convertAllToModel: <T>(_c: string, d: T) => d }
});

const now = new Date("2026-10-19T12:00:00Z");
const files = [{ id: "FILE77", title: "Slide 1", url: "https://cdn.example.com/1.png", mediaType: "image", seconds: 8 }];

describe("ScreenManifestHelper build timing", () => {
  let logSpy: Mock<typeof console.log>;
  const pendingMs = ScreenManifestHelper.pendingLogMs;
  const lines = () => logSpy.mock.calls.map((c) => String(c.arguments[0])).filter((l) => l.startsWith("SLOW_MANIFEST"));

  beforeEach(() => {
    // jest.useFakeTimers(): fake Date (from the real now) and timers.
    mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });
    getPlaylist = mock.fn();
    logSpy = mock.method(console, "log", () => undefined);
  });
  afterEach(() => {
    mock.timers.reset();
    logSpy.mock.restore();
    delete process.env.SLOW_REQUEST_MS;
    ScreenManifestHelper.pendingLogMs = pendingMs;
  });

  it("logs one line naming the slow provider step for a slow build", async () => {
    process.env.SLOW_REQUEST_MS = "20";
    getPlaylist.mock.mockImplementation(async () => { mock.timers.tick(60); return files; });
    const manifest = await ScreenManifestHelper.build(repos, "CHU1", "GRP9", now);
    assert.deepEqual(manifest.occurrences[0].items.map((i) => i.title), ["Slide 1"]);
    const out = lines();
    assert.equal(out.length, 1);
    assert.match(out[0], /^SLOW_MANIFEST \d+ms entries=1 occurrences=\d+ items=1 /);
    assert.ok(out[0].split(" ").includes("files:signpresenter=1x/60ms"));
    for (const secret of [
      "CHU1", "GRP9", "8383735095", "playlists", "FILE77", "cdn.example.com", "Lobby", "Slide"
    ]) assert.ok(!out[0].includes(secret));
  });

  it("logs nothing for a fast build", async () => {
    process.env.SLOW_REQUEST_MS = "5000";
    getPlaylist.mock.mockImplementation(async () => files);
    await ScreenManifestHelper.build(repos, "CHU1", "GRP9", now);
    assert.equal(lines().length, 0);
  });

  it("logs the step still waiting when a build runs past the pending mark, so a Lambda timeout still leaves a trace", async () => {
    process.env.SLOW_REQUEST_MS = "5000";
    ScreenManifestHelper.pendingLogMs = 20;
    let release: (value: typeof files) => void;
    let called: () => void;
    const started = new Promise<void>((r) => { called = r; });
    getPlaylist.mock.mockImplementation(() => { called(); return new Promise((r) => { release = r; }); });
    const build = ScreenManifestHelper.build(repos, "CHU1", "GRP9", now);
    await started;
    mock.timers.tick(20);
    await Promise.resolve();
    let out = lines();
    assert.equal(out.length, 1);
    assert.match(out[0], /^SLOW_MANIFEST_PENDING 20ms waiting=files:signpresenter=1 /);
    assert.ok(!out[0].includes("waiting=none"));
    release(files);
    await build;
    out = lines();
    assert.equal(out.length, 1);
    for (const secret of ["CHU1", "GRP9", "8383735095", "FILE77"]) assert.ok(!out[0].includes(secret));
  });
});
