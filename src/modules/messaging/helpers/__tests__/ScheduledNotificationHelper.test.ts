// Scheduled push notifications (ChurchAppsSupport#1411): the one-minute timer claims due rows,
// resolves the audience at send time, and hands off to the normal notification pipeline.
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type { Mock } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { assertCalledWith, callArgs, objectContains } from "../../../../__tests__/assertHelpers.js";
import type { NotificationHelper } from "../NotificationHelper.js";
import type { Repos } from "../../repositories/index.js";
import type { Device, NotificationPreference, ScheduledNotification } from "../../models/index.js";

// Only the repos and methods a test touches exist; the rest of Repos is never reached. Mocks keep each
// method's parameters but return plain fixtures, so only the parameter lists are checked.
type MockedMethods<T> = { [M in keyof T]?: T[M] extends (...args: infer A) => unknown ? (...args: A) => unknown : T[M] };
type RepoMocks = { [K in keyof Repos]?: MockedMethods<Repos[K]> };
const asRepos = (mocks: RepoMocks) => mocks as Repos;

// NotificationHelper.createNotifications is recreated in beforeEach (mockReset + mockImplementation).
const notificationHelperMock = { createNotifications: mock.fn<typeof NotificationHelper.createNotifications>() };
mock.module("../NotificationHelper.js", { exports: { NotificationHelper: notificationHelperMock } });
const webPushMock = { setVapidDetails: mock.fn(), sendNotification: mock.fn() };
mock.module("web-push", { exports: { default: webPushMock, ...webPushMock } });
mock.module("../../../../shared/helpers/Environment.js", { exports: { Environment: {} } });
mock.module("../../../../shared/infrastructure/RepoManager.js", { exports: { RepoManager: { getRepos: mock.fn(async () => ({ groupMember: { loadForGroup: mock.fn(async () => [{ personId: "P1" }, { personId: "P2" }, { personId: "SENDER" }]) } })) } } });

const { ScheduledNotificationHelper } = await import("../ScheduledNotificationHelper.js");
const { PushAudienceHelper } = await import("../PushAudienceHelper.js");

const webPush = (personId: string) => ({ personId, fcmToken: "webpush:" + JSON.stringify({ endpoint: "https://push.example/" + personId, keys: { p256dh: "a", auth: "b" } }) });

function makeRepos(rows: ScheduledNotification[], opts: { claim?: boolean; devices?: Device[]; prefs?: NotificationPreference[] } = {}) {
  return asRepos({
    scheduledNotification: {
      loadDue: mock.fn(async (): Promise<ScheduledNotification[]> => rows),
      claim: mock.fn(async (): Promise<boolean> => opts.claim ?? true),
      markSent: mock.fn(async (): Promise<void> => undefined),
      markRetry: mock.fn(async (): Promise<void> => undefined),
      markFailed: mock.fn(async (): Promise<void> => undefined)
    },
    device: { loadByChurchId: mock.fn(async (): Promise<Device[]> => opts.devices ?? [webPush("P1"), webPush("P2"), webPush("SENDER"), { personId: "P3", fcmToken: "ExponentPushToken[x]" }]) },
    notificationPreference: { loadByPersonIds: mock.fn(async (): Promise<NotificationPreference[]> => opts.prefs ?? []) }
  });
}

const now = new Date("2026-11-12T15:00:00Z");
const row = (over: Partial<ScheduledNotification> = {}): ScheduledNotification => ({ id: "S1", churchId: "C1", audience: "church", title: "Main session", message: "Starts in 15 minutes", sendAt: new Date("2026-11-12T14:59:00Z"), attemptCount: 0, createdByPersonId: "SENDER", ...over });

beforeEach(() => {
  notificationHelperMock.createNotifications = mock.fn<typeof NotificationHelper.createNotifications>(async (ids: string[]) => ids.map((personId) => ({ personId, deliveryMethod: "push" })));
});

// The repo methods are mock.fn()s typed as the repo's methods.
const asMock = (fn: unknown) => fn as Mock<(...args: unknown[]) => unknown>;

// toHaveBeenCalledWith(...leading, expect.objectContaining({ ...options, navData: expect.objectContaining(navData) })).
function assertCreateCalled(leading: unknown[], options: object, navData: object) {
  const calls = callArgs(notificationHelperMock.createNotifications);
  const matches = (args: unknown[]) => args.length === leading.length + 1
    && isDeepStrictEqual(args.slice(0, leading.length), leading)
    && objectContains(args[leading.length], options)
    && objectContains((args[leading.length] as { navData?: unknown }).navData, navData);
  assert.ok(calls.some(matches), `expected a matching createNotifications call, got ${JSON.stringify(calls)}`);
}

describe("ScheduledNotificationHelper.dispatchDue", () => {
  it("claims a due row, sends it to everyone with the app and marks it sent", async () => {
    const repos = makeRepos([row()]);
    await ScheduledNotificationHelper.dispatchDue(repos, now);
    assertCalledWith(asMock(repos.scheduledNotification.claim), "S1");
    assertCreateCalled([["P1", "P2"], "C1", "churchPushNotification", "S1", "Starts in 15 minutes", "/mobile/notifications", "SENDER"], { deliveryStartLevel: 1, deliveryTitle: "Main session" }, { link: "/mobile/notifications" });
    assertCalledWith(asMock(repos.scheduledNotification.markSent), "S1", 2, 2);
  });

  it("sends a group row to the group's members with the group link", async () => {
    const repos = makeRepos([row({ audience: "group", groupId: "G1" })]);
    await ScheduledNotificationHelper.dispatchDue(repos, now);
    assertCreateCalled([["P1", "P2"], "C1", "groupPushNotification", "S1", "Starts in 15 minutes", "/mobile/groups/G1", "SENDER"], {}, { innerType: "group", innerId: "G1" });
  });

  it("skips a row another worker already claimed", async () => {
    const repos = makeRepos([row()], { claim: false });
    await ScheduledNotificationHelper.dispatchDue(repos, now);
    assert.equal(notificationHelperMock.createNotifications.mock.callCount(), 0);
  });

  it("fails rather than sends a row first claimed more than 30 minutes late", async () => {
    const repos = makeRepos([row({ sendAt: new Date("2026-11-12T14:29:00Z") })]);
    await ScheduledNotificationHelper.dispatchDue(repos, now);
    assert.equal(notificationHelperMock.createNotifications.mock.callCount(), 0);
    assertCalledWith(asMock(repos.scheduledNotification.markFailed), "S1", "missed send window");
  });

  it("retries a failed send, then gives up after three attempts", async () => {
    notificationHelperMock.createNotifications.mock.mockImplementation(async () => { throw new Error("boom"); });
    const repos = makeRepos([row()]);
    await ScheduledNotificationHelper.dispatchDue(repos, now);
    assertCalledWith(asMock(repos.scheduledNotification.markRetry), "S1", "boom");

    const repos2 = makeRepos([row({ attemptCount: 2 })]);
    await ScheduledNotificationHelper.dispatchDue(repos2, now);
    assertCalledWith(asMock(repos2.scheduledNotification.markFailed), "S1", "boom");
  });
});

describe("PushAudienceHelper.getChurchPushPreview", () => {
  it("counts people with a web-push device, minus the sender and anyone who turned push off", async () => {
    const repos = makeRepos([], { prefs: [{ churchId: "C1", personId: "P2", allowPush: false }] });
    const preview = await PushAudienceHelper.getChurchPushPreview(repos, "C1", "SENDER");
    assert.deepEqual(preview.eligiblePersonIds, ["P1"]);
    assert.equal(preview.totalMembers, 3);
    assert.equal(preview.pushDisabledCount, 1);
    assert.equal(preview.excludedSenderCount, 1);
  });
});
