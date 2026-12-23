import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type { Repos } from "../../repositories/Repos.js";

type Sent = [string[], string, string, string, string, string, undefined, { emailByPerson: Record<string, { subject: string; html: string }> }];
const settings = new Map<string, string>();
let devices: Record<string, unknown>[] = [];
let refreshWorks = false;
const send = mock.fn(async (...args: Sent) => args[0]);

mock.module("@churchapps/content-providers", {
  exports: {
    setProviderSecret: (): void => undefined,
    getProviderConfig: () => ({ id: "dropbox" }),
    getProvider: () => ({ name: "Dropbox", requiresAuth: true }),
    navigateToPath: undefined,
    DEFAULT_MANIFEST_INDEX_URL: undefined,
    fetchProviderConfig: undefined,
    TokenHelper: class {
      isTokenExpired(auth: { expires_in: number }) { return auth.expires_in <= 0; }
      async refreshToken() { return refreshWorks ? { access_token: "new", refresh_token: "r2", created_at: Math.floor(Date.now() / 1000), expires_in: 3600 } : null; }
    }
  }
});
mock.module("../../../../shared/helpers/NotificationService.js", { exports: { NotificationService: { createNotifications: send } } });
mock.module("../../../../shared/modules/index.js", {
  exports: {
    getMembershipModuleGateway: () => ({
      loadChurch: async () => ({ timeZone: "America/Chicago" }),
      loadSetting: async (_c: string, key: string) => settings.get(key) ?? null,
      saveSetting: async (_c: string, key: string, value: string) => { settings.set(key, value); },
      loadSettingsByKey: async (key: string) => (settings.has(key) ? [{ churchId: "CHU1", value: settings.get(key) }] : [])
    }),
    getMessagingModuleGateway: () => ({ loadDevicesByApp: async () => devices })
  }
});

const { ScreenReadinessHelper } = await import("../ScreenReadinessHelper.js");
const { ProviderAuthHelper } = await import("../ProviderAuthHelper.js");

let auth: Record<string, unknown>;
const repos = {
  contentProviderAuth: {
    loadAll: async () => (auth ? [auth] : []),
    load: async () => auth,
    loadChurchLevelByProvider: async () => auth,
    save: async (a: Record<string, unknown>) => { auth = a; }
  },
  screenGroup: { load: async (): Promise<null> => null, convertToModel: (): null => null }
} as unknown as Repos;

const saturday = new Date("2026-10-24T15:00:00Z"); // 10 am in Chicago
const screen = (id: string, status: object, more = {}) => ({ id, label: "TV " + id, contentType: "freeplayScreen", contentId: "G", lastActiveDate: new Date(saturday.getTime() - 60000), status, ...more });
const good = { readyThrough: "2026-10-31T00:00:00Z", missing: [] as string[] };
const run = (now = saturday) => ScreenReadinessHelper.run(repos, now);
const html = () => send.mock.calls.at(-1).arguments[7].emailByPerson.P1.html;

describe("ScreenReadinessHelper.run", () => {
  beforeEach(() => {
    settings.clear();
    settings.set("freeplayReadinessEmail", JSON.stringify({ enabled: true, personIds: ["P1"] }));
    devices = [];
    auth = undefined;
    refreshWorks = false;
    send.mock.resetCalls();
  });

  it("stays quiet unless the church turned it on and chose someone", async () => {
    devices = [screen("1", {})];
    for (const value of [null, { enabled: false, personIds: ["P1"] }, { enabled: true, personIds: [] }]) {
      settings.set("freeplayReadinessEmail", JSON.stringify(value));
      await run();
    }
    settings.clear();
    await run();
    assert.equal(send.mock.callCount(), 0);
  });

  it("only looks during the church's own Saturday daytime", async () => {
    devices = [screen("1", {})];
    await run(new Date("2026-10-24T13:59:00Z")); // 8:59 am
    await run(new Date("2026-10-25T01:00:00Z")); // 8 pm
    await run(new Date("2026-10-23T15:00:00Z")); // Friday
    assert.equal(send.mock.callCount(), 0);
  });

  it("lists the screens that aren't ready and skips the ones that are, manual ones and retired ones", async () => {
    devices = [
      screen("1", { ...good, missing: ["a.mp4"] }),
      screen("2", { ...good, stale: ["Lobby"] }),
      screen("3", { ...good, readyThrough: "2026-10-25T14:00:00Z" }),
      screen("4", { ...good, configHash: "old" }, { lastActiveDate: new Date(saturday.getTime() - 7200000) }),
      screen("5", good),
      screen("6", {}, { contentType: "b1church" }),
      screen("7", {}, { lastActiveDate: new Date(saturday.getTime() - 40 * 86400000) })
    ];
    await run();
    assert.equal(send.mock.callCount(), 1);
    assert.deepEqual([1, 2, 3, 4, 5, 6, 7].filter((n) => html().includes("TV " + n)), [1, 2, 3, 4]);
    assert.match(send.mock.calls[0].arguments[4], /^4 screens/);
  });

  it("mentions a screen once a week", async () => {
    devices = [screen("1", {})];
    await run();
    devices.push(screen("2", {}));
    await run(new Date(saturday.getTime() + 1800000));
    await run(new Date(saturday.getTime() + 3600000));
    assert.equal(send.mock.callCount(), 2);
    assert.ok(!html().includes("TV 1"));
    await run(new Date(saturday.getTime() + 7 * 86400000));
    assert.equal(send.mock.callCount(), 3);
  });

  it("doesn't repeat an email whose sending failed", async () => {
    devices = [screen("1", {})];
    mock.method(console, "error", () => undefined);
    send.mock.mockImplementationOnce(async () => { throw new Error("smtp"); });
    await run();
    await run();
    assert.equal(send.mock.callCount(), 1);
  });

  it("reports a provider login that can't be refreshed, and stops once it can", async () => {
    auth = { id: "A1", churchId: "CHU1", providerId: "dropbox", accessToken: "t", refreshToken: "r", expiresAt: new Date(Date.now() - 1000) };
    await ProviderAuthHelper.getAuth(repos, "CHU1", null, "dropbox");
    assert.deepEqual((await ProviderAuthHelper.loadFailed(repos, "CHU1")).map((a) => a.id), ["A1"]);
    await run();
    assert.match(html(), /Dropbox/);

    settings.delete("freeplayReadinessSent");
    refreshWorks = true;
    await run();
    assert.equal(send.mock.callCount(), 1);
    assert.deepEqual(await ProviderAuthHelper.loadFailed(repos, "CHU1"), []);
  });
});
