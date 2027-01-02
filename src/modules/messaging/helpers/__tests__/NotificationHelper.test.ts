// Contract test for socket→push escalation when recipient offline with webpush device.
// Mocks WebPushHelper, ExpoPushHelper, DeliveryHelper, apihelper (ESM), Environment, axios.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import type { ChildParent } from "../../../../shared/modules/MembershipModuleGateway.js";
import type { Mock } from "node:test";
import { assertCalledWith, assertCalledWithMatching, assertObjectContains, callArgs, objectContains } from "../../../../__tests__/assertHelpers.js";
import type { EmailHelper } from "@churchapps/apihelper";
import type { WebPushHelper } from "../WebPushHelper.js";
import type { NotificationDebugTrace } from "../NotificationHelper.js";
import type { DeliveryHelper } from "../DeliveryHelper.js";
import type { Repos } from "../../repositories/index.js";
import type { Connection, Conversation, Device, Message, Notification, NotificationEntityMute, NotificationPreference, NotificationPreferenceOverride, PrivateMessage } from "../../models/index.js";

// Only the repos and methods a test touches exist; the rest of Repos is never reached. Mocks keep each
// method's parameters but return plain fixtures, so only the parameter lists are checked.
type MockedMethods<T> = { [M in keyof T]?: T[M] extends (...args: infer A) => unknown ? (...args: A) => unknown : T[M] };
type RepoMocks = { [K in keyof Repos]?: MockedMethods<Repos[K]> };
const asRepos = (mocks: RepoMocks) => mocks as Repos;
type Row = Record<string, unknown>;

const sendBulkTypedMessagesMock = mock.fn<typeof WebPushHelper.sendBulkTypedMessages>(async () => [{ token: "webpush:fake", success: true, gone: false, retryable: false }]);

mock.module("../WebPushHelper.js", {
  exports: {
    B1_ADMIN_PUSH_APP: "B1AdminPwa",
    WebPushHelper: {
      sendBulkTypedMessages: sendBulkTypedMessagesMock,
      isWebPushToken: (t?: string) => !!t && t.startsWith("webpush:"),
      getEndpointFromToken: (t?: string) => {
        if (!t || !t.startsWith("webpush:")) return null;
        const parsed = JSON.parse(t.substring("webpush:".length));
        return parsed?.endpoint || null;
      },
      getConfigSummary: () => ({ instanceId: "test-instance" }),
      getEndpointSummary: () => ({ endpointHost: "example.com" })
    }
  }
});

// ExpoPushHelper: no-op to avoid accidentally exercising expo-server-sdk.
mock.module("../ExpoPushHelper.js", { exports: { ExpoPushHelper: { sendBulkTypedMessages: mock.fn(async () => []) } } });

// DeliveryHelper mock: should NOT be called in this test (recipient is offline).
const sendMessagesMock = mock.fn<typeof DeliveryHelper.sendMessages>(async () => 0);
mock.module("../DeliveryHelper.js", { exports: { DeliveryHelper: { sendMessages: sendMessagesMock } } });

const sendTemplatedEmailMock = mock.fn<typeof EmailHelper.sendTemplatedEmail>(async () => undefined);
mock.module("@churchapps/apihelper", { exports: { EmailHelper: { sendEmail: mock.fn(async () => undefined), sendTemplatedEmail: sendTemplatedEmailMock } } });

mock.module("../../../../shared/helpers/Environment.js", { exports: { Environment: { getEnvironmentName: () => "test", b1AdminRoot: "https://admin.example.org/" } } });

// Content gateway: event notes link through the event's group.
// Recreated where the Jest test called mockReset; the gateway reads it at call time.
let loadEventMock = mock.fn<(churchId: string, id: string) => Promise<unknown>>();
mock.module("../../../../shared/modules/ContentModuleGateway.js", { exports: { getContentModuleGateway: () => ({ loadEvent: loadEventMock }) } });

// Membership gateway: the sender display name comes from the church record.
const loadChurchMock = mock.fn<(churchId: string) => Promise<unknown>>(async () => ({ id: "CHU1", name: "Grace Church" }));
const loadGroupMemberPersonIdsMock = mock.fn<(churchId: string, groupId: string) => Promise<string[]>>(async () => []);
const loadSettingMock = mock.fn<(churchId: string, keyName: string) => Promise<string | null>>(async () => null);
let parents: Partial<ChildParent>[] = [];
mock.module("../../../../shared/modules/MembershipModuleGateway.js", { exports: { getMembershipModuleGateway: () => ({ loadChurch: loadChurchMock, loadGroupMemberPersonIds: loadGroupMemberPersonIdsMock, loadParents: async () => parents, loadSetting: loadSettingMock }) } });

// Doing gateway: task and card note titles come from the task (#1586).
const loadTaskMock = mock.fn<(churchId: string, id: string) => Promise<unknown>>(async () => null);
mock.module("../../../../shared/modules/DoingModuleGateway.js", { exports: { getDoingModuleGateway: () => ({ loadTask: loadTaskMock }) } });

// axios: unused on the socket/push escalation path under test.
mock.module("axios", { exports: { default: { post: mock.fn() }, post: mock.fn() } });

const { NotificationHelper } = await import("../NotificationHelper.js");
const { ChurchEmailLimiter } = await import("../../../../shared/helpers/ChurchEmailLimiter.js");

// The repo methods are mock.fn()s typed as the repo's methods.
describe("NotificationHelper.attemptDeliveryWithEscalation", () => {
  beforeEach(() => {
    sendBulkTypedMessagesMock.mock.resetCalls();
    sendMessagesMock.mock.resetCalls();
    sendBulkTypedMessagesMock.mock.mockImplementation(async () => [{ token: "webpush:fake", success: true, gone: false, retryable: false }]);
    sendMessagesMock.mock.mockImplementation(async () => 0);
  });

  function buildRepos(opts: { connections?: Connection[]; devices?: Device[]; pref?: NotificationPreference }) {
    return {
      connection: { loadForNotification: mock.fn(async (): Promise<Connection[]> => opts.connections ?? []) },
      notification: { loadNewCounts: mock.fn(async () => ({ notificationCount: 1, pmCount: 0 })) },
      notificationPreference: { loadByPersonId: mock.fn(async () => opts.pref ?? { allowPush: true, emailFrequency: "individual" }) },
      notificationPreferenceOverride: { loadForPerson: mock.fn(async (): Promise<NotificationPreferenceOverride[]> => []) },
      notificationEntityMute: { loadForPerson: mock.fn(async (): Promise<NotificationEntityMute[]> => []) },
      device: {
        loadForPerson: mock.fn(async (): Promise<Device[]> => opts.devices ?? []),
        deleteByFcmToken: mock.fn(async () => {})
      },
      deliveryLog: { save: mock.fn(async () => ({})) }
    };
  }

  it("escalates to web push when the recipient has no live socket", async () => {
    const repos = buildRepos({
      connections: [], // offline
      devices: [{ fcmToken: "webpush:" + JSON.stringify({ endpoint: "https://e/x", keys: { p256dh: "p", auth: "a" } }) }]
    });
    NotificationHelper.init(asRepos(repos));

    const result = await NotificationHelper.attemptDeliveryWithEscalation(
      "CHU00000001",
      "PER00000001",
      0, // start at socket level
      "Title text",
      "Body text",
      "privateMessage",
      "PMID00001"
    );

    assert.equal(sendMessagesMock.mock.callCount(), 0); // socket path not invoked
    assert.equal(sendBulkTypedMessagesMock.mock.callCount(), 1);

    const args = sendBulkTypedMessagesMock.mock.calls[0].arguments;
    const tokens = args[0] as string[];
    assert.equal(tokens.length, 1);
    assert.equal(tokens[0].startsWith("webpush:"), true);
    assert.equal(args[1], "Title text");
    assert.equal(args[2], "Body text");
    assert.equal(args[3], "privateMessage");
    assert.equal(args[4], "PMID00001");

    assert.equal(result, "push");
  });

  describe("with B1Admin installed", () => {
    const device = (appName: string, id: string, deviceInfo: string): Device => ({ appName, deviceInfo, fcmToken: "webpush:" + JSON.stringify({ endpoint: "https://e/" + id, keys: { p256dh: "p", auth: "a" } }) });
    const send = async (devices: Device[], navData: Record<string, unknown>) => {
      NotificationHelper.init(asRepos(buildRepos({ devices })));
      const result = await NotificationHelper.attemptDeliveryWithEscalation("CHU1", "PER1", 1, "T", "B", "notification", "NOT1", navData);
      const calls = sendBulkTypedMessagesMock.mock.calls;
      return { result, ids: (calls[0]?.arguments[0] as string[] || []).map((t) => JSON.parse(t.slice(8)).endpoint.slice(10)), extra: calls[0]?.arguments[5] };
    };

    it("sends staff items to B1Admin once per device, and still to the person's other devices", async () => {
      const { ids, extra } = await send(
        [device("B1AppPwa", "member-phone", "phone"), device("B1AdminPwa", "admin-phone", "phone"), device("B1AppPwa", "member-tablet", "tablet")],
        { innerType: "event", innerId: "E1", link: "https://admin.example.org/calendars/approvals?request=E1" }
      );
      assert.deepEqual(ids, ["admin-phone", "member-tablet"]);
      assert.equal(extra?.churchId, "CHU1");
    });

    it("routes tasks and form submissions without a link to B1Admin", async () => {
      assert.deepEqual((await send([device("B1AdminPwa", "admin", "phone")], { innerType: "form", innerId: "F1" })).ids, ["admin"]);
    });

    it("keeps member items out of B1Admin", async () => {
      const both = [device("B1AppPwa", "member", "phone"), device("B1AdminPwa", "admin", "phone")];
      assert.deepEqual((await send(both, { innerType: "groupJoinRequest", innerId: "G1", link: "/mobile/groups/G1" })).ids, ["member"]);
    });

    it("falls through to email when B1Admin is the only device and the item is for members", async () => {
      const { ids, result } = await send([device("B1AdminPwa", "admin", "phone")], { innerType: "assignment", innerId: "P1" });
      assert.deepEqual(ids, []);
      assert.equal(result, "email");
    });

    it("does not treat a lookalike host as the admin site", async () => {
      assert.deepEqual((await send([device("B1AdminPwa", "admin", "phone")], { innerType: "x", link: "https://admin.example.org.evil.test/a" })).ids, []);
    });
  });

  it("also attempts push when the recipient is online (socket success no longer suppresses push)", async () => {
    sendMessagesMock.mock.mockImplementationOnce(async () => 1);

    const repos = buildRepos({
      connections: [{ socketId: "abc", churchId: "CHU00000001" }],
      devices: [{ fcmToken: "webpush:" + JSON.stringify({ endpoint: "https://e/x", keys: { p256dh: "p", auth: "a" } }) }]
    });
    NotificationHelper.init(asRepos(repos));

    const result = await NotificationHelper.attemptDeliveryWithEscalation(
      "CHU00000001",
      "PER00000001",
      0,
      "Title",
      "Body",
      "notification",
      "NID0001"
    );

    assert.equal(sendMessagesMock.mock.callCount(), 1);
    assert.equal(sendBulkTypedMessagesMock.mock.callCount(), 1);
    assert.equal(result, "push");
  });

  it("returns socket when online but the recipient has no push devices", async () => {
    sendMessagesMock.mock.mockImplementationOnce(async () => 1);

    const repos = buildRepos({
      connections: [{ socketId: "abc", churchId: "CHU00000001" }],
      devices: []
    });
    NotificationHelper.init(asRepos(repos));

    const result = await NotificationHelper.attemptDeliveryWithEscalation(
      "CHU00000001",
      "PER00000001",
      0,
      "Title",
      "Body",
      "notification",
      "NID0001"
    );

    assert.equal(sendMessagesMock.mock.callCount(), 1);
    assert.equal(sendBulkTypedMessagesMock.mock.callCount(), 0);
    assert.equal(result, "socket");
  });

  it("falls through to email when allowPush is false", async () => {
    const repos = buildRepos({
      connections: [],
      devices: [{ fcmToken: "webpush:" + JSON.stringify({ endpoint: "https://e/x", keys: { p256dh: "p", auth: "a" } }) }],
      pref: { allowPush: false, emailFrequency: "individual" }
    });
    NotificationHelper.init(asRepos(repos));

    const result = await NotificationHelper.attemptDeliveryWithEscalation(
      "CHU00000001",
      "PER00000001",
      0,
      "Title",
      "Body",
      "notification",
      "NID0001"
    );

    assert.equal(sendMessagesMock.mock.callCount(), 0);
    assert.equal(sendBulkTypedMessagesMock.mock.callCount(), 0);
    assert.equal(result, "email");
  });

  it("keeps the item on the push track when the web push provider fails transiently", async () => {
    sendBulkTypedMessagesMock.mock.mockImplementationOnce(async () => [
      {
        token: "webpush:fake",
        success: false,
        gone: false,
        retryable: true,
        diagnosticCode: "push-provider-server-error",
        statusCode: 503,
        errorMessage: "temporary upstream failure"
      }
    ]);

    const repos = buildRepos({
      connections: [],
      devices: [{ fcmToken: "webpush:" + JSON.stringify({ endpoint: "https://e/x", keys: { p256dh: "p", auth: "a" } }) }]
    });
    NotificationHelper.init(asRepos(repos));

    const result = await NotificationHelper.attemptDeliveryWithEscalation(
      "CHU00000001",
      "PER00000001",
      0,
      "Title text",
      "Body text",
      "privateMessage",
      "PMID00001"
    );

    assert.equal(sendBulkTypedMessagesMock.mock.callCount(), 1);
    assert.equal(result, "push");
  });
});

describe("NotificationHelper.checkShouldNotify privateMessage", () => {
  beforeEach(() => {
    sendBulkTypedMessagesMock.mock.resetCalls();
    sendMessagesMock.mock.resetCalls();
  });

  function buildPrivateMessageRepos(privateMessage: PrivateMessage, opts: { connections?: Connection[]; devices?: Device[]; pref?: NotificationPreference; overrides?: NotificationPreferenceOverride[]; existingDm?: Notification[] } = {}) {
    const savedNotifications: Notification[] = [];
    return {
      privateMessage: {
        loadByConversationId: mock.fn(async () => ({ ...privateMessage })),
        save: mock.fn(async (pm: PrivateMessage) => pm)
      },
      message: { loadLatestPerPerson: mock.fn(async (): Promise<Message[]> => []) },
      connection: { loadForNotification: mock.fn(async (): Promise<Connection[]> => opts.connections ?? []) },
      notification: {
        loadNewCounts: mock.fn(async () => ({ notificationCount: 0, pmCount: 1 })),
        loadExistingUnread: mock.fn(async () => opts.existingDm ?? savedNotifications.filter((n) => n.contentType === "privateMessage" && n.isNew)),
        save: mock.fn(async (n: Notification) => {
          if (n.id) {
            const existing = savedNotifications.find((s) => s.id === n.id);
            if (existing) Object.assign(existing, n);
            return n;
          }
          const row = { ...n, id: `NDM_${savedNotifications.length + 1}` };
          savedNotifications.push(row);
          return row;
        })
      },
      notificationPreference: { loadByPersonId: mock.fn(async () => opts.pref ?? { allowPush: true, emailFrequency: "individual" }) },
      notificationPreferenceOverride: { loadForPerson: mock.fn(async (): Promise<NotificationPreferenceOverride[]> => opts.overrides ?? []) },
      notificationEntityMute: { loadForPerson: mock.fn(async (): Promise<NotificationEntityMute[]> => []) },
      device: {
        loadForPerson: mock.fn(async (): Promise<Device[]> => opts.devices ?? [{ fcmToken: "webpush:" + JSON.stringify({ endpoint: "https://e/x", keys: { p256dh: "p", auth: "a" } }) }]),
        deleteByFcmToken: mock.fn(async () => {})
      },
      deliveryLog: { save: mock.fn(async () => ({})) }
    };
  }

  it("notifies only the other participant when the sender is resolved", async () => {
    const repos = buildPrivateMessageRepos({
      id: "PM1",
      churchId: "CHU1",
      conversationId: "CONV1",
      fromPersonId: "PER_A",
      toPersonId: "PER_B"
    });
    NotificationHelper.init(asRepos(repos));

    await NotificationHelper.checkShouldNotify(
      { churchId: "CHU1", id: "CONV1", contentType: "privateMessage" } as Conversation,
      { id: "MSG1", churchId: "CHU1", conversationId: "CONV1", displayName: "User A", content: "Hello" } as Message,
      "PER_A"
    );

    assert.ok(repos.privateMessage.save.mock.callCount() > 0);
    const saved = repos.privateMessage.save.mock.calls.at(-1)?.arguments[0];
    assert.equal(saved.notifyPersonId, "PER_B");
    assert.equal(sendBulkTypedMessagesMock.mock.callCount(), 1);
    assert.equal(repos.device.loadForPerson.mock.callCount(), 1);
  });

  it("loads diagnostic device details on request even when push delivery is disabled", async () => {
    const repos = buildPrivateMessageRepos(
      { id: "PM1", churchId: "CHU1", conversationId: "CONV1", fromPersonId: "A", toPersonId: "B" },
      { devices: [{ id: "DEV1" }], pref: { allowPush: false, emailFrequency: "daily" } }
    );
    NotificationHelper.init(asRepos(repos));
    const conversation = { churchId: "CHU1", id: "CONV1", contentType: "privateMessage" };
    const message = { id: "MSG1", churchId: "CHU1", conversationId: "CONV1", displayName: "A", content: "Hello" };

    await NotificationHelper.checkShouldNotify(conversation, message, "A");
    assert.equal(repos.device.loadForPerson.mock.callCount(), 0);

    const trace: NotificationDebugTrace = { steps: [] };
    await NotificationHelper.checkShouldNotify(conversation, message, "A", undefined, trace);
    assert.equal(repos.device.loadForPerson.mock.callCount(), 1);
    assert.deepEqual(trace.steps.find(step => step.step === "notify-resolve-private-message-recipient")?.data, { notifyPersonId: "B", recipientDeviceCount: 1, recipientDeviceIds: ["DEV1"] });
  });

  it("creates a privateMessage notification row for the recipient that stays escalatable", async () => {
    // Online recipient (socket), no push devices: the delivery records "socket"
    // rather than early-returning, so the timer can escalate it while unread.
    sendMessagesMock.mock.mockImplementationOnce(async () => 1);
    const repos = buildPrivateMessageRepos(
      { id: "PM1", churchId: "CHU1", conversationId: "CONV1", fromPersonId: "PER_A", toPersonId: "PER_B" },
      { connections: [{ socketId: "s1", churchId: "CHU1" }], devices: [] }
    );
    NotificationHelper.init(asRepos(repos));

    await NotificationHelper.checkShouldNotify(
      { churchId: "CHU1", id: "CONV1", contentType: "privateMessage" } as Conversation,
      { id: "MSG1", churchId: "CHU1", conversationId: "CONV1", displayName: "User A", content: "Hello" } as Message,
      "PER_A"
    );

    assert.equal(sendMessagesMock.mock.callCount(), 1); // socket delivered
    const created = repos.notification.save.mock.calls[0]?.arguments[0];
    assert.equal(created.contentType, "privateMessage");
    assert.equal(created.personId, "PER_B");
    assert.equal(created.category, "direct_messages");
    assert.equal(created.contentId, "PM1");
    const finalSave = repos.notification.save.mock.calls.at(-1)?.arguments[0];
    assert.equal(finalSave.deliveryMethod, "socket");
    assert.notEqual(finalSave.isNew, false);
  });

  it("delivers every consecutive message over the socket (no unread-dedup swallow)", async () => {
    sendMessagesMock.mock.mockImplementation(async () => 1);
    const repos = buildPrivateMessageRepos(
      { id: "PM1", churchId: "CHU1", conversationId: "CONV1", fromPersonId: "PER_A", toPersonId: "PER_B" },
      { connections: [{ socketId: "s1", churchId: "CHU1" }], devices: [] }
    );
    NotificationHelper.init(asRepos(repos));

    const conv = { churchId: "CHU1", id: "CONV1", contentType: "privateMessage" } as Conversation;
    await NotificationHelper.checkShouldNotify(conv, { id: "MSG1", churchId: "CHU1", conversationId: "CONV1", displayName: "User A", content: "One" } as Message, "PER_A");
    await NotificationHelper.checkShouldNotify(conv, { id: "MSG2", churchId: "CHU1", conversationId: "CONV1", displayName: "User A", content: "Two" } as Message, "PER_A");

    assert.equal(sendMessagesMock.mock.callCount(), 2); // both pinged the socket
    // Reuse: the second message shares the conversation's existing unread row.
    const createCalls = repos.notification.save.mock.calls.filter((c) => !c.arguments[0].id).length;
    assert.equal(createCalls, 1);
  });

  it("suppresses notification when the sender is not one of the conversation participants", async () => {
    const repos = buildPrivateMessageRepos({
      id: "PM1",
      churchId: "CHU1",
      conversationId: "CONV1",
      fromPersonId: "PER_A",
      toPersonId: "PER_B"
    });
    NotificationHelper.init(asRepos(repos));

    await NotificationHelper.checkShouldNotify(
      { churchId: "CHU1", id: "CONV1", contentType: "privateMessage" } as Conversation,
      { id: "MSG1", churchId: "CHU1", conversationId: "CONV1", displayName: "Unknown", content: "Hello" } as Message,
      "anonymous"
    );

    assert.equal(sendBulkTypedMessagesMock.mock.callCount(), 0);
    const saved = repos.privateMessage.save.mock.calls.at(-1)?.arguments[0];
    assert.equal(saved.notifyPersonId, null);
  });

  it("mute-parks a direct message when the in_app channel is suppressed (masterMute)", async () => {
    const repos = buildPrivateMessageRepos(
      { id: "PM1", churchId: "CHU1", conversationId: "CONV1", fromPersonId: "PER_A", toPersonId: "PER_B" },
      { connections: [{ socketId: "s1", churchId: "CHU1" }], pref: { allowPush: true, emailFrequency: "individual", masterMute: true } }
    );
    NotificationHelper.init(asRepos(repos));

    await NotificationHelper.checkShouldNotify(
      { churchId: "CHU1", id: "CONV1", contentType: "privateMessage" } as Conversation,
      { id: "MSG1", churchId: "CHU1", conversationId: "CONV1", displayName: "User A", content: "Hello" } as Message,
      "PER_A"
    );

    assert.equal(sendMessagesMock.mock.callCount(), 0); // no socket ping
    assert.equal(sendBulkTypedMessagesMock.mock.callCount(), 0); // no push
    assert.equal(sendTemplatedEmailMock.mock.callCount(), 0); // no email
    const finalNotif = repos.notification.save.mock.calls.at(-1)?.arguments[0];
    assert.equal(finalNotif.deliveryMethod, "muted");
    assert.equal(finalNotif.isNew, false);
    // Badge (pmCount) dropped: notifyPersonId cleared.
    const finalPm = repos.privateMessage.save.mock.calls.at(-1)?.arguments[0];
    assert.equal(finalPm.notifyPersonId, null);
  });

  it("delivers a direct message normally when in_app is allowed (default prefs)", async () => {
    sendMessagesMock.mock.mockImplementationOnce(async () => 1);
    const repos = buildPrivateMessageRepos(
      { id: "PM1", churchId: "CHU1", conversationId: "CONV1", fromPersonId: "PER_A", toPersonId: "PER_B" },
      { connections: [{ socketId: "s1", churchId: "CHU1" }], devices: [] }
    );
    NotificationHelper.init(asRepos(repos));

    await NotificationHelper.checkShouldNotify(
      { churchId: "CHU1", id: "CONV1", contentType: "privateMessage" } as Conversation,
      { id: "MSG1", churchId: "CHU1", conversationId: "CONV1", displayName: "User A", content: "Hello" } as Message,
      "PER_A"
    );

    assert.equal(sendMessagesMock.mock.callCount(), 1);
    const payload = sendMessagesMock.mock.calls[0].arguments[1];
    assert.equal(payload.action, "privateMessage");
    assert.equal(payload.conversationId, "CONV1");
    const finalNotif = repos.notification.save.mock.calls.at(-1)?.arguments[0];
    assert.equal(finalNotif.deliveryMethod, "socket");
  });
});

describe("NotificationHelper.escalateDelivery direct messages", () => {
  beforeEach(() => {
    sendBulkTypedMessagesMock.mock.resetCalls();
    sendMessagesMock.mock.resetCalls();
    sendBulkTypedMessagesMock.mock.mockImplementation(async () => [{ token: "webpush:fake", success: true, gone: false, retryable: false }]);
  });

  it("escalates an unread DM notification row to push without touching the PM table", async () => {
    const saved: Notification[] = [];
    const repos = {
      notification: {
        loadPendingEscalation: mock.fn(async (): Promise<Notification[]> => [
          {
            id: "NDM1",
            churchId: "CHU1",
            personId: "PER_B",
            contentType: "privateMessage",
            contentId: "PM1",
            message: "New Message from User A",
            triggeredByPersonId: "PER_A",
            deliveryMethod: "socket",
            category: "direct_messages",
            isNew: true
          }
        ]),
        loadNewCounts: mock.fn(async () => ({ notificationCount: 0, pmCount: 1 })),
        save: mock.fn(async (n: Notification) => { saved.push(n); return n; })
      },
      connection: { loadForNotification: mock.fn(async (): Promise<Connection[]> => []) },
      notificationPreference: { loadByPersonId: mock.fn(async () => ({ allowPush: true, emailFrequency: "individual" })) },
      notificationPreferenceOverride: { loadForPerson: mock.fn(async (): Promise<NotificationPreferenceOverride[]> => []) },
      notificationEntityMute: { loadForPerson: mock.fn(async (): Promise<NotificationEntityMute[]> => []) },
      device: { loadForPerson: mock.fn(async () => [{ fcmToken: "webpush:" + JSON.stringify({ endpoint: "https://e/x", keys: { p256dh: "p", auth: "a" } }) }]), deleteByFcmToken: mock.fn(async () => {}) },
      deliveryLog: { save: mock.fn(async () => ({})) }
      // no privateMessage repo — escalation must not reach for it
    };
    NotificationHelper.init(asRepos(repos));

    const result = await NotificationHelper.escalateDelivery();

    assert.equal(sendBulkTypedMessagesMock.mock.callCount(), 1);
    const args = sendBulkTypedMessagesMock.mock.calls[0].arguments;
    assert.equal(args[3], "privateMessage"); // push carries the DM type
    assert.equal(args[4], "PM1");
    assert.equal(saved.at(-1)?.deliveryMethod, "push");
    assert.equal(result.notificationsEscalated, 1);
    assert.equal((result as Row).pmsEscalated, undefined);
  });
});

describe("NotificationHelper.sendEmailNotifications direct messages", () => {
  beforeEach(() => {
    sendTemplatedEmailMock.mock.resetCalls();
    sendTemplatedEmailMock.mock.mockImplementation(async () => undefined);
    loadChurchMock.mock.resetCalls();
  });

  it("keeps each recipient's order, opt-outs, frequency and first allowed sender", async t => {
    const row = (id: string, personId: string, category = "tasks", triggeredByPersonId?: string): Notification =>
      ({ id, churchId: "CHU1", personId, category, triggeredByPersonId });
    const rows = [
      row("a1", "A", "tasks", "X"),
      row("b1", "B"),
      row("a2", "A", "direct_messages", "Y"),
      row("c1", "C"),
      row("d1", "D"),
      row("a3", "A", "direct_messages", "X"),
      row("e1", "E")
    ];
    const saved: Notification[] = [];
    const pref = (personId: string, emailFrequency: string): NotificationPreference => ({ churchId: "CHU1", personId, emailFrequency });
    const savePref = mock.fn(async (value: NotificationPreference) => value);
    const loadPrefs = mock.fn(async () => [pref("B", "never"), pref("A", "daily"), pref("C", "individual"), pref("A", "never"), pref("E", "daily")]);
    const loadOverrides = mock.fn(async () => [{ personId: "A", categoryKey: "tasks", channel: "email", optedIn: false }]);
    NotificationHelper.init(asRepos({
      notification: {
        loadUndelivered: async () => rows,
        save: async (n: Notification) => { saved.push(n); return n; }
      },
      notificationPreference: { loadByPersonIds: loadPrefs, save: savePref },
      notificationPreferenceOverride: { loadByPersonIds: loadOverrides }
    }));
    t.mock.method(NotificationHelper, "getEmailData", async () => [
      { id: "A", email: "a@example.com" },
      { id: "D", email: "d@example.com" },
      { id: "X", email: "x@example.com" },
      { id: "Y", email: "y@example.com" }
    ]);
    const send = t.mock.method(NotificationHelper, "sendEmailNotification", async () => {});

    const result = await NotificationHelper.sendEmailNotifications("daily");

    assertCalledWith(loadPrefs, ["A", "B", "C", "D", "E"]);
    assertCalledWith(loadOverrides, ["A", "D", "E"]);
    assert.equal(savePref.mock.callCount(), 1);
    assert.equal(savePref.mock.calls[0].arguments[0].personId, "D");
    assert.deepEqual(saved.map(n => [n.id, n.deliveryMethod]), [["b1", "complete"], ["a1", "complete"]]);
    assert.deepEqual(send.mock.calls.map(({ arguments: [email, notifications, replyTo] }) =>
      [email, notifications.map(n => n.id), replyTo]), [
      ["a@example.com", ["a2", "a3"], "y@example.com"],
      ["d@example.com", ["d1"], undefined]
    ]);
    assert.equal(result.notificationsProcessed, rows.length);
  });

  it("renders a DM digest email from notification rows and never loads PM rows", async () => {
    const savedComplete: Notification[] = [];
    const repos = {
      notification: {
        loadUndelivered: mock.fn(async (): Promise<Notification[]> => [
          {
            id: "NDM1",
            churchId: "CHU1",
            personId: "PER_B",
            contentType: "privateMessage",
            contentId: "PM1",
            message: "New Message from Jane Doe",
            triggeredByPersonId: "PER_A",
            deliveryMethod: "email",
            category: "direct_messages"
          }
        ]),
        save: mock.fn(async (n: Notification) => { savedComplete.push(n); return n; })
      },
      notificationPreference: { loadByPersonIds: mock.fn(async () => [{ personId: "PER_B", churchId: "CHU1", emailFrequency: "individual" }]) },
      notificationPreferenceOverride: { loadByPersonIds: mock.fn(async (): Promise<NotificationPreferenceOverride[]> => []) },
      deliveryLog: { save: mock.fn(async () => ({})) }
      // no privateMessage repo — the digest must not touch PM rows
    };
    NotificationHelper.init(asRepos(repos));
    const spy = mock.method(NotificationHelper, "getEmailData", async () => [
      { id: "PER_B", email: "recipient@example.com" },
      { id: "PER_A", email: "sender@example.com" }
    ]);

    const result = await NotificationHelper.sendEmailNotifications("individual");

    assert.equal(sendTemplatedEmailMock.mock.callCount(), 1);
    const args = sendTemplatedEmailMock.mock.calls[0].arguments;
    assert.equal(args[4], "New Message from Jane Doe"); // subject
    assert.equal(args[7], "sender@example.com"); // reply-to
    assert.equal(args[0], '"Grace Church" <support@churchapps.org>'); // church name as sender display name
    assert.equal(args[3], "https://admin.example.org"); // header link follows the install's admin root
    assertCalledWith(loadChurchMock, "CHU1");
    assert.equal(savedComplete.at(-1)?.deliveryMethod, "complete");
    assert.equal((result as Row).pmsProcessed, undefined);
    spy.mock.restore();
  });

  it("sanitizes SES subjects and splits semicolon-separated addresses", async () => {
    const repos = {
      notification: {
        loadUndelivered: mock.fn(async (): Promise<Notification[]> => [
          {
            id: "N1",
            churchId: "CHU1",
            personId: "PER_B",
            contentType: "task",
            contentId: "T1",
            message: "Please review\nthis item",
            category: "tasks"
          }
        ]),
        save: mock.fn(async (n: Notification) => n)
      },
      notificationPreference: { loadByPersonIds: mock.fn(async () => [{ personId: "PER_B", churchId: "CHU1", emailFrequency: "individual" }]) },
      notificationPreferenceOverride: { loadByPersonIds: mock.fn(async (): Promise<NotificationPreferenceOverride[]> => []) },
      deliveryLog: { save: mock.fn(async () => ({})) }
    };
    NotificationHelper.init(asRepos(repos));
    const spy = mock.method(NotificationHelper, "getEmailData", async () => [{ id: "PER_B", email: "a@example.com; b@example.com" }]);

    await NotificationHelper.sendEmailNotifications("individual");

    assert.equal(sendTemplatedEmailMock.mock.callCount(), 2);
    assert.equal(sendTemplatedEmailMock.mock.calls[0].arguments[1], "a@example.com");
    assert.equal(sendTemplatedEmailMock.mock.calls[1].arguments[1], "b@example.com");
    assert.equal(sendTemplatedEmailMock.mock.calls[0].arguments[4], "New Notification: Please review this item");
    assert.doesNotMatch(sendTemplatedEmailMock.mock.calls[0].arguments[4], /[\r\n]/);
    assert.equal(sendTemplatedEmailMock.mock.calls[1].arguments[0], '"Grace Church" <support@churchapps.org>');
    assert.equal(loadChurchMock.mock.callCount(), 1); // church resolved once per digest, not per address
    spy.mock.restore();
  });

  it("names the volunteer in a serving request email so a shared inbox can tell who it is for", async () => {
    const repos = {
      notification: {
        loadUndelivered: mock.fn(async (): Promise<Notification[]> => [{ id: "N3", churchId: "CHU1", personId: "PER_B", contentType: "assignment", contentId: "PLAN1", message: "Volunteer Requests: Sunday AM - Greeter. Please log in and confirm.", category: "serving_schedule" }]),
        save: mock.fn(async (n: Notification) => n)
      },
      notificationPreference: { loadByPersonIds: mock.fn(async () => [{ personId: "PER_B", churchId: "CHU1", emailFrequency: "individual" }]) },
      notificationPreferenceOverride: { loadByPersonIds: mock.fn(async (): Promise<NotificationPreferenceOverride[]> => []) },
      deliveryLog: { save: mock.fn(async () => ({})) }
    };
    NotificationHelper.init(asRepos(repos));
    const spy = mock.method(NotificationHelper, "getEmailData", async () => [{ id: "PER_B", email: "family@example.com", firstName: "Donald", displayName: "Donald Clark" }]);

    await NotificationHelper.sendEmailNotifications("individual");

    assert.equal(sendTemplatedEmailMock.mock.callCount(), 1);
    assert.equal(sendTemplatedEmailMock.mock.calls[0].arguments[4], "New Notification: Volunteer Request for Donald Clark");
    assert.ok(sendTemplatedEmailMock.mock.calls[0].arguments[5].includes("<p>Hi Donald,</p>"));
    spy.mock.restore();
  });

  it("falls back to the bare support address when the church lookup fails", async () => {
    loadChurchMock.mock.mockImplementationOnce(async () => { throw new Error("db down"); });
    const repos = {
      notification: {
        loadUndelivered: mock.fn(async (): Promise<Notification[]> => [{ id: "N2", churchId: "CHU1", personId: "PER_B", contentType: "task", contentId: "T2", message: "Hello", category: "tasks" }]),
        save: mock.fn(async (n: Notification) => n)
      },
      notificationPreference: { loadByPersonIds: mock.fn(async () => [{ personId: "PER_B", churchId: "CHU1", emailFrequency: "individual" }]) },
      notificationPreferenceOverride: { loadByPersonIds: mock.fn(async (): Promise<NotificationPreferenceOverride[]> => []) },
      deliveryLog: { save: mock.fn(async () => ({})) }
    };
    NotificationHelper.init(asRepos(repos));
    const spy = mock.method(NotificationHelper, "getEmailData", async () => [{ id: "PER_B", email: "a@example.com" }]);

    await NotificationHelper.sendEmailNotifications("individual");

    assert.equal(sendTemplatedEmailMock.mock.callCount(), 1);
    assert.equal(sendTemplatedEmailMock.mock.calls[0].arguments[0], "support@churchapps.org");
    spy.mock.restore();
  });
});

describe("NotificationHelper.createNotifications emailImmediate", () => {
  function buildRepos(opts: { pref?: NotificationPreference; existing?: Notification[] } = {}) {
    return {
      notification: {
        loadExistingUnread: mock.fn(async (): Promise<Notification[]> => opts.existing ?? []),
        loadNewCounts: mock.fn(async () => ({ notificationCount: 0, pmCount: 0 })),
        save: mock.fn(async (n: Notification) => ({ ...n, id: n.id || `NOTIF_${n.personId}` }))
      },
      connection: { loadForNotification: mock.fn(async (): Promise<Connection[]> => []) },
      notificationPreference: { loadByPersonId: mock.fn(async () => opts.pref ?? { allowPush: true, emailFrequency: "individual" }) },
      notificationPreferenceOverride: { loadForPerson: mock.fn(async (): Promise<NotificationPreferenceOverride[]> => []) },
      notificationEntityMute: { loadForPerson: mock.fn(async (): Promise<NotificationEntityMute[]> => []) },
      device: { loadForPerson: mock.fn(async (): Promise<Device[]> => []), deleteByFcmToken: mock.fn(async () => {}) },
      deliveryLog: { save: mock.fn(async () => ({})) }
    };
  }

  const recipientEmail = async () => [{ id: "PER1", email: "per1@example.com", firstName: "Demo", displayName: "Demo User" }];
  let getEmailDataSpy: Mock<typeof NotificationHelper.getEmailData>;
  let peopleInChurchSpy: Mock<typeof NotificationHelper.peopleInChurch>;

  beforeEach(() => {
    sendTemplatedEmailMock.mock.resetCalls();
    sendTemplatedEmailMock.mock.mockImplementation(async () => undefined);
    getEmailDataSpy = mock.method(NotificationHelper, "getEmailData");
    peopleInChurchSpy = mock.method(NotificationHelper, "peopleInChurch", async (_churchId: string, ids: string[]) => ids);
  });

  afterEach(() => {
    getEmailDataSpy.mock.restore();
    peopleInChurchSpy.mock.restore();
  });

  it("keeps workflow-owned app alerts visible without an unread-email escalation", async () => {
    const repos = buildRepos();
    NotificationHelper.init(asRepos(repos));
    const result = await NotificationHelper.createNotifications(["PER1"], "CHU1", "assignment", "PLAN1", "Volunteer Requests: Sample service", undefined, undefined, { appOnly: true, category: "serving_schedule" });
    assertObjectContains(result[0], { deliveryMethod: "complete", isNew: true, category: "serving_schedule" });
    assert.equal(sendTemplatedEmailMock.mock.callCount(), 0);
  });

  it("gates workflow emails by church membership and member preferences", async () => {
    NotificationHelper.init(asRepos(buildRepos({ pref: { emailFrequency: "never" } })));
    assert.ok((await NotificationHelper.sendWorkflowEmail("CHU1", "PER1", "CARD1", "volunteer@example.test", "S", "<p>Body</p>")).includes("skipped"));
    NotificationHelper.init(asRepos(buildRepos()));
    peopleInChurchSpy.mock.mockImplementation(async () => []);
    assert.ok((await NotificationHelper.sendWorkflowEmail("CHU1", "OTHER", "CARD1", "volunteer@example.test", "S", "<p>Body</p>")).includes("not in this church"));
    assert.equal(sendTemplatedEmailMock.mock.callCount(), 0);
  });

  it("keeps approval/rate-limited workflow emails out of the unread queue", async () => {
    const repos = buildRepos(); NotificationHelper.init(asRepos(repos));
    const reserve = mock.method(ChurchEmailLimiter, "reserve", async (): Promise<null> => null);
    try {
      assert.ok((await NotificationHelper.sendWorkflowEmail("CHU1", "PER1", "CARD1", "volunteer@example.test", "S", "<p>Body</p>")).includes("blocked"));
      assert.equal(sendTemplatedEmailMock.mock.callCount(), 0); assert.equal(repos.notification.save.mock.callCount(), 0);
    } finally { reserve.mock.restore(); }
  });

  it("settles a workflow email reservation after a successful or uncertain transport attempt", async () => {
    NotificationHelper.init(asRepos(buildRepos()));
    const reserve = mock.method(ChurchEmailLimiter, "reserve", async () => ["reserve1"]);
    const settle = mock.method(ChurchEmailLimiter, "settle", async () => {});
    try {
      assert.equal(await NotificationHelper.sendWorkflowEmail("CHU1", "PER1", "CARD1", "volunteer@example.test", "S", "<p>Body</p>"), "sent");
      assert.equal(sendTemplatedEmailMock.mock.calls[0].arguments[0], '"Grace Church" <support@churchapps.org>');
      assert.equal(sendTemplatedEmailMock.mock.calls[0].arguments[3], "https://admin.example.org");
      assertCalledWith(settle, "CHU1", "reserve1", true);
      sendTemplatedEmailMock.mock.mockImplementationOnce(async () => { throw new Error("transport timeout"); });
      await assert.rejects(NotificationHelper.sendWorkflowEmail("CHU1", "PER1", "CARD1", "volunteer@example.test", "S", "<p>Body</p>"), (e: Error) => e.message.includes("timeout"));
      // toHaveBeenCalledWith("CHU1", "reserve1", false, expect.stringContaining("timeout"))
      assert.ok(callArgs(settle).some((a) => a.length === 4 && a[0] === "CHU1" && a[1] === "reserve1" && a[2] === false && typeof a[3] === "string" && a[3].includes("timeout")), JSON.stringify(callArgs(settle)));
    } finally { reserve.mock.restore(); settle.mock.restore(); }
  });

  it("drops recipients who are not in the notifying church", async () => {
    const repos = buildRepos();
    NotificationHelper.init(asRepos(repos));
    peopleInChurchSpy.mock.mockImplementation(async () => []);
    const result = await NotificationHelper.createNotifications(["OTHER_CHURCH_PERSON"], "CHU1", "task", "T1", "hi", undefined, undefined, { emailImmediate: true });
    assert.deepEqual(result, []);
    assert.equal(sendTemplatedEmailMock.mock.callCount(), 0);
  });

  it("sends the per-recipient rich email, logs delivery, and marks the row complete when the gate allows", async () => {
    const repos = buildRepos();
    NotificationHelper.init(asRepos(repos));
    getEmailDataSpy.mock.mockImplementation(recipientEmail);

    const result = await NotificationHelper.createNotifications(
      ["PER1"],
      "CHU1",
      "event",
      "EVT1",
      "Reminder message",
      "https://b1.church/event/1",
      undefined,
      { category: "event_reminders", deliveryStartLevel: 1, emailImmediate: true, emailByPerson: { PER1: { subject: "Custom subject", html: "<p>Custom html</p>" } } }
    );

    assert.equal(sendTemplatedEmailMock.mock.callCount(), 1);
    const args = sendTemplatedEmailMock.mock.calls[0].arguments;
    assert.equal(args[0], '"Grace Church" <support@churchapps.org>');
    assert.equal(args[1], "per1@example.com");
    assert.equal(args[3], "https://admin.example.org");
    assert.equal(args[4], "Custom subject");
    assert.equal(args[5], "<p>Custom html</p>");
    assertCalledWithMatching(repos.deliveryLog.save, { deliveryMethod: "email", success: true, personId: "PER1" });
    assert.equal(result[0].deliveryMethod, "complete");
  });

  it("draws church-authored email from the church's allowance and skips the send when it is exhausted", async () => {
    const repos = buildRepos();
    NotificationHelper.init(asRepos(repos));
    getEmailDataSpy.mock.mockImplementation(recipientEmail);
    const reserve = mock.method(ChurchEmailLimiter, "reserve");
    reserve.mock.mockImplementationOnce(async () => ["R1"], 0);
    reserve.mock.mockImplementationOnce(async () => null, 1);
    const settle = mock.method(ChurchEmailLimiter, "settle", async () => {});
    const opts = { emailImmediate: true, churchAuthored: true, emailByPerson: { PER1: { subject: "S", html: "<p>h</p>" } } };

    await NotificationHelper.createNotifications(["PER1"], "CHU1", "task", "TPL1", "S", undefined, undefined, opts);
    // toHaveBeenCalledWith("CHU1", "workflowEmail", [expect.objectContaining({ address, personId })])
    assert.ok(callArgs(reserve).some((a) => a.length === 3 && a[0] === "CHU1" && a[1] === "workflowEmail" && Array.isArray(a[2]) && a[2].length === 1 && objectContains(a[2][0], { address: "per1@example.com", personId: "PER1" })), JSON.stringify(callArgs(reserve)));
    assertCalledWith(settle, "CHU1", "R1", true);
    assert.equal(sendTemplatedEmailMock.mock.callCount(), 1);

    await NotificationHelper.createNotifications(["PER1"], "CHU1", "task", "TPL1", "S", undefined, undefined, opts);
    assert.equal(sendTemplatedEmailMock.mock.callCount(), 1);
    assertCalledWithMatching(repos.deliveryLog.save, { success: false, errorMessage: "Daily email limit reached" });
    reserve.mock.restore();
    settle.mock.restore();
  });

  describe("who a church-written email is from", () => {
    // [appName, appUrl, replyTo, logoUrl] as passed to the email template
    const identity = () => { const a = sendTemplatedEmailMock.mock.calls.at(-1)!.arguments; return [a[2], a[3], a[7], a[8]]; };
    const useChurch = (supportContact: string | null) => {
      loadChurchMock.mock.mockImplementation(async () => ({ id: "CHU1", name: "Grace Church", subDomain: "grace" }));
      loadSettingMock.mock.mockImplementation(async (_churchId, keyName) => ({ supportContact, logoLight: "https://cdn.example.org/logo.png" })[keyName] ?? null);
    };
    const sendStep = (from: { churchAuthored?: boolean; asChurch?: boolean }) => {
      getEmailDataSpy.mock.mockImplementation(recipientEmail);
      return NotificationHelper.createNotifications(["PER1"], "CHU1", "email", "TPL1", "S", undefined, undefined, { emailImmediate: true, ...from, emailByPerson: { PER1: { subject: "S", html: "<p>h</p>" } } });
    };
    const sendServingRequest = () => NotificationHelper.sendWorkflowEmail("CHU1", "PER1", "CARD1", "volunteer@example.test", "S", "<p>Body</p>");
    let reserve: Mock<typeof ChurchEmailLimiter.reserve>, settle: Mock<typeof ChurchEmailLimiter.settle>;

    beforeEach(() => {
      NotificationHelper.init(asRepos(buildRepos()));
      reserve = mock.method(ChurchEmailLimiter, "reserve", async () => ["R1"]);
      settle = mock.method(ChurchEmailLimiter, "settle", async () => {});
    });
    afterEach(() => {
      reserve.mock.restore();
      settle.mock.restore();
      loadChurchMock.mock.mockImplementation(async () => ({ id: "CHU1", name: "Grace Church" }));
      loadSettingMock.mock.mockImplementation(async () => null);
    });

    for (const [name, send] of [["workflow email", () => sendStep({ churchAuthored: true })], ["scheduled reminder", () => sendStep({ asChurch: true })], ["serving request", sendServingRequest]] as const) {
      it(`${name}: shows the church's name and site, and replies go to its Support Contact`, async () => {
        useChurch("office@grace.example");
        await send();
        assert.deepEqual(identity(), ["Grace Church", "https://grace.b1.church", "office@grace.example", "https://cdn.example.org/logo.png"]);
      });

      it(`${name}: sets no reply address when the Support Contact is a link`, async () => {
        useChurch("grace.example/contact");
        await send();
        assert.deepEqual(identity(), ["Grace Church", "https://grace.b1.church", undefined, "https://cdn.example.org/logo.png"]);
      });

      it(`${name}: still sends when the church and its settings can't be loaded`, async () => {
        loadChurchMock.mock.mockImplementation(async () => { throw new Error("db down"); });
        loadSettingMock.mock.mockImplementation(async () => { throw new Error("db down"); });
        await send();
        assert.equal(sendTemplatedEmailMock.mock.calls.at(-1)!.arguments[0], "support@churchapps.org");
        assert.deepEqual(identity(), ["B1.church", "https://admin.example.org", undefined, undefined]);
      });
    }

    it("keeps B1's own notices as B1.church with no reply address", async () => {
      useChurch("office@grace.example");
      await sendStep({});
      assert.deepEqual(identity(), ["B1.church", "https://admin.example.org", undefined, undefined]);
    });

    it("sends a scheduled reminder without drawing on the church's email allowance", async () => {
      useChurch("office@grace.example");
      await sendStep({ asChurch: true });
      assert.equal(identity()[0], "Grace Church");
      assert.equal(reserve.mock.callCount(), 0);
    });
  });

  describe("copies to parents", () => {
    const mom = { childId: "kid", childName: "Emma", childEmail: "Home@example.com", personId: "mom", email: "home@example.com" };
    afterEach(() => { parents = []; });
    const people = ["kid", "sib", "mom"].map((id) => ({ id, email: id === "sib" ? "sib@example.com" : "home@example.com" }));

    it("emails the child's own schedule to the parent, once per shared address, only when asked", async () => {
      parents = [mom];
      NotificationHelper.init(asRepos(buildRepos()));
      getEmailDataSpy.mock.mockImplementation(async () => people);
      const opts = { emailImmediate: true, emailByPerson: { kid: { subject: "Your Serving Schedule", html: "<p>Emma's</p>" } } };
      const saved = await NotificationHelper.createNotifications(["kid"], "CHU1", "plan", "M1", "Your serving schedule", undefined, undefined, { ...opts, includeParents: true });
      assert.deepEqual(saved.map((n) => [n.personId, n.message]), [["kid", "Your serving schedule"], ["mom", "For Emma: Your serving schedule"]]);
      assert.equal(sendTemplatedEmailMock.mock.callCount(), 1);
      const [, to, , , subject, html] = sendTemplatedEmailMock.mock.calls[0].arguments;
      assert.deepEqual([to, subject, html], ["home@example.com", "For Emma: Your Serving Schedule", "<p>Emma's</p>"]);
      assert.equal((await NotificationHelper.createNotifications(["kid"], "CHU1", "plan", "M1", "Leader notice")).length, 1);
    });

    it("keeps a parent's own request and one per child apart, but doesn't repeat an unread one", async () => {
      parents = [mom, { ...mom, childId: "sib", childName: "Noah" }];
      const existing = [{ personId: "mom", message: "For Emma: Volunteer Requests: Sunday" }, { personId: "kid", message: "Volunteer Requests: Sunday" }];
      NotificationHelper.init(asRepos(buildRepos({ existing: existing as Notification[] })));
      const saved = await NotificationHelper.createNotifications(["kid", "sib", "mom"], "CHU1", "assignment", "P1", "Volunteer Requests: Sunday", undefined, undefined, { includeParents: true });
      assert.deepEqual(saved.map((n) => [n.personId, n.message]).sort(), [["mom", "For Noah: Volunteer Requests: Sunday"], ["mom", "Volunteer Requests: Sunday"], ["sib", "Volunteer Requests: Sunday"]]);
    });
  });

  it("bypasses the unread-dedup guard so an unread earlier row does not swallow an explicit send", async () => {
    const repos = buildRepos({ existing: [{ personId: "PER1" }] });
    NotificationHelper.init(asRepos(repos));
    getEmailDataSpy.mock.mockImplementation(recipientEmail);

    const result = await NotificationHelper.createNotifications(
      ["PER1"],
      "CHU1",
      "assignment",
      "PLA1",
      "Second offset reminder",
      undefined,
      undefined,
      { category: "serving_schedule", deliveryStartLevel: 1, emailImmediate: true }
    );

    assert.equal(repos.notification.loadExistingUnread.mock.callCount(), 0);
    assert.equal(sendTemplatedEmailMock.mock.callCount(), 1);
    assert.equal(result.length, 1);
  });

  it("suppresses the send when the gate denies (masterMute) but still persists the row as complete", async () => {
    const repos = buildRepos({ pref: { allowPush: true, emailFrequency: "individual", masterMute: true } });
    NotificationHelper.init(asRepos(repos));
    getEmailDataSpy.mock.mockImplementation(recipientEmail);

    const result = await NotificationHelper.createNotifications(
      ["PER1"],
      "CHU1",
      "event",
      "EVT1",
      "Reminder message",
      undefined,
      undefined,
      { category: "event_reminders", deliveryStartLevel: 1, emailImmediate: true }
    );

    assert.equal(sendTemplatedEmailMock.mock.callCount(), 0);
    assert.equal(result[0].deliveryMethod, "complete");
  });

  it("falls back to generic subject/body when emailByPerson has no entry for the recipient", async () => {
    const repos = buildRepos();
    NotificationHelper.init(asRepos(repos));
    getEmailDataSpy.mock.mockImplementation(recipientEmail);

    await NotificationHelper.createNotifications(
      ["PER1"],
      "CHU1",
      "event",
      "EVT1",
      "Reminder message",
      "https://b1.church/event/1",
      undefined,
      { category: "event_reminders", deliveryStartLevel: 1, emailImmediate: true, emailByPerson: { OTHER_PERSON: { subject: "x", html: "y" } } }
    );

    assert.equal(sendTemplatedEmailMock.mock.callCount(), 1);
    const args = sendTemplatedEmailMock.mock.calls[0].arguments;
    assert.equal(args[4], "Reminder message");
    assert.ok(args[5].includes("Reminder message"));
    assert.ok(args[5].includes("https://b1.church/event/1"));
  });

  it("leaves the row in its normal escalation state when the recipient has no email address on file", async () => {
    const repos = buildRepos();
    NotificationHelper.init(asRepos(repos));
    getEmailDataSpy.mock.mockImplementation(async () => []);

    const result = await NotificationHelper.createNotifications(
      ["PER1"],
      "CHU1",
      "event",
      "EVT1",
      "Reminder message",
      undefined,
      undefined,
      { category: "event_reminders", deliveryStartLevel: 1, emailImmediate: true }
    );

    assert.equal(sendTemplatedEmailMock.mock.callCount(), 0);
    assert.notEqual(result[0].deliveryMethod, "complete");
  });
});

describe("NotificationHelper.sendEmailNotification volunteer requests", () => {
  beforeEach(() => {
    sendTemplatedEmailMock.mock.resetCalls();
    sendTemplatedEmailMock.mock.mockImplementation(async () => undefined);
    NotificationHelper.init(asRepos({ notification: { save: mock.fn(async (n: Notification) => n) }, deliveryLog: { save: mock.fn(async () => ({})) } }));
  });

  it("keeps the position's period and breaks before the confirm line", async () => {
    const notification = { id: "N1", churchId: "CHU1", personId: "PER1", contentType: "assignment", contentId: "A1", message: "Volunteer Requests: Oct 25, 2026 - Session 1 - Teacher. Please log in and confirm." } as Notification;

    await NotificationHelper.sendEmailNotification("volunteer@example.com", [notification]);

    assert.equal(sendTemplatedEmailMock.mock.callCount(), 1);
    const content: string = sendTemplatedEmailMock.mock.calls[0].arguments[5];
    assert.doesNotMatch(content.replace(/<[^>]+>/g, ""), /Teacher\.Please/);
    assert.ok(content.includes("<h4>Oct 25, 2026 - Session 1 - Teacher.</h4>"));
  });

  it("escapes a volunteer's decline reason in the leader email", async () => {
    const notification = { id: "N2", churchId: "CHU1", personId: "PER1", contentType: "assignment", contentId: "P1", message: "Jane declined serving as Usher for Sunday AM. Reason: <img src=x onerror=alert(1)> & out of town" } as Notification;

    await NotificationHelper.sendEmailNotification("leader@example.com", [notification]);

    const content: string = sendTemplatedEmailMock.mock.calls[0].arguments[5];
    assert.ok(!content.includes("<img"));
    assert.ok(content.includes("Reason: &lt;img src=x onerror=alert(1)&gt; &amp; out of town"));
  });
});

describe("NotificationHelper.checkShouldNotify conversation message text", () => {
  let createNotificationsSpy: Mock<typeof NotificationHelper.createNotifications>;

  beforeEach(() => {
    NotificationHelper.init(asRepos({
      message: {
        loadLatestPerPerson: mock.fn(async () => [
          { personId: "PER_A", messageType: "comment", timeSent: new Date("2026-10-30") },
          { personId: "PER_B", messageType: "comment", timeSent: new Date("2026-10-31") }
        ])
      },
      device: { loadForPerson: mock.fn(async (): Promise<Device[]> => []) }
    }));
    createNotificationsSpy = mock.method(NotificationHelper, "createNotifications", async (): Promise<Notification[]> => []);
  });

  afterEach(() => {
    createNotificationsSpy.mock.restore();
    loadTaskMock.mock.mockImplementation(async () => null);
  });

  const notify = async (conversation: Conversation) => {
    await NotificationHelper.checkShouldNotify({ id: "CONV1", churchId: "CHU1", contentId: "C1", ...conversation }, { id: "MSG1", churchId: "CHU1", conversationId: "CONV1" } as Message, "PER_A");
    return createNotificationsSpy.mock.calls[0].arguments[4];
  };

  it("adds the conversation title when there is one", async () => {
    assert.equal(await notify({ contentType: "task", title: "Task #12" }), "New message: Task #12");
  });

  it("does not print null for a conversation with no title", async () => {
    assert.equal(await notify({ contentType: "task", title: null }), "New message");
  });

  it("does not print null when a group name cannot be resolved and there is no title", async () => {
    assert.equal(await notify({ contentType: "group", title: null }), "New message");
  });

  // #1586: task note threads are titled "Task #<id> Notes"; the notification should name the task.
  it("names the task instead of its id for task notes", async () => {
    loadTaskMock.mock.mockImplementation(async () => ({ id: "wseHZndiKmT", title: "Fix the projector" }));
    const message = await notify({ contentType: "task", contentId: "wseHZndiKmT", title: "Task #wseHZndiKmT Notes" });
    assert.equal(message, "New message: Fix the projector Notes");
    assertCalledWith(loadTaskMock, "CHU1", "wseHZndiKmT");
  });

  it("names the task instead of its id for workflow card notes", async () => {
    loadTaskMock.mock.mockImplementation(async () => ({ id: "CARD1", title: "Call the new family" }));
    assert.equal(await notify({ contentType: "workflowCard", contentId: "CARD1", title: "Card CARD1 Notes" }), "New message: Call the new family Notes");
  });

  it("keeps the stored title when the task cannot be loaded", async () => {
    loadTaskMock.mock.mockImplementationOnce(async () => { throw new Error("db down"); });
    assert.equal(await notify({ contentType: "task", title: "Task #12 Notes" }), "New message: Task #12 Notes");
  });
});

// #1495: a note notification should open the note where it was written.
describe("NotificationHelper.checkShouldNotify note links (#1495)", () => {
  let createNotificationsSpy: Mock<typeof NotificationHelper.createNotifications>;

  beforeEach(() => {
    NotificationHelper.init(asRepos({
      message: { loadLatestPerPerson: mock.fn(async () => [{ personId: "PER_B", messageType: "comment", timeSent: new Date("2026-10-31") }]) },
      device: { loadForPerson: mock.fn(async (): Promise<Device[]> => []) }
    }));
    createNotificationsSpy = mock.method(NotificationHelper, "createNotifications", async (): Promise<Notification[]> => []);
    loadEventMock = mock.fn<(churchId: string, id: string) => Promise<unknown>>();
  });

  afterEach(() => {
    createNotificationsSpy.mock.restore();
  });

  const linkFor = async (contentType: string) => {
    await NotificationHelper.checkShouldNotify({ id: "CONV1", churchId: "CHU1", contentType, contentId: "C1", title: "Notes" } as Conversation, { id: "MSG1", churchId: "CHU1", conversationId: "CONV1" } as Message, "PER_A");
    return createNotificationsSpy.mock.calls.at(-1).arguments[5];
  };

  it("links event notes to the event's group calendar in B1 Admin", async () => {
    loadEventMock.mock.mockImplementation(async () => ({ id: "C1", groupId: "G1" }));
    assert.equal(await linkFor("eventNote"), "https://admin.example.org/groups/G1?view=calendar");
    assertCalledWith(loadEventMock, "CHU1", "C1");
  });

  it("leaves an event note without a group unlinked", async () => {
    loadEventMock.mock.mockImplementation(async () => ({ id: "C1" }));
    assert.equal(await linkFor("eventNote"), undefined);
  });

  it("links person notes to the person's notes in B1 Admin", async () => {
    assert.equal(await linkFor("person"), "https://admin.example.org/people/C1?view=notes");
    assert.equal(await linkFor("personConfidential"), "https://admin.example.org/people/C1?view=notes");
  });

  it("links workflow card notes to the task in B1 Admin", async () => {
    assert.equal(await linkFor("workflowCard"), "https://admin.example.org/serving/tasks/C1");
  });

  it("links group notes to the group's notes in the app", async () => {
    assert.equal(await linkFor("groupNote"), "/mobile/groups/C1?openChat=1&chatTab=notes");
  });
});

// ChurchAppsSupport#1676: staff and the requester discuss an event request in one thread.
describe("NotificationHelper.checkShouldNotify event request discussion", () => {
  let createNotificationsSpy: Mock<typeof NotificationHelper.createNotifications>;
  const conversation: Conversation = { id: "CONV1", churchId: "CHU1", contentType: "eventRequest", contentId: "EVT1" };
  const message = { id: "MSG1", churchId: "CHU1", conversationId: "CONV1" } as Message;

  const setup = (posters: string[], event: Record<string, unknown> | null) => {
    NotificationHelper.init(asRepos({ message: { loadLatestPerPerson: mock.fn(async () => posters.map((personId, i) => ({ personId, messageType: "comment", timeSent: new Date(2026, 10, i + 1) }))) } }));
    loadEventMock.mock.mockImplementationOnce(async () => event);
  };

  // peopleIds and link of each createNotifications call
  const calls = () => createNotificationsSpy.mock.calls.map((c) => ({ people: c.arguments[0], contentType: c.arguments[2], contentId: c.arguments[3], message: c.arguments[4], link: c.arguments[5] }));

  beforeEach(() => {
    loadEventMock = mock.fn<(churchId: string, id: string) => Promise<unknown>>();
    createNotificationsSpy = mock.method(NotificationHelper, "createNotifications", async (): Promise<Notification[]> => []);
  });

  afterEach(() => {
    createNotificationsSpy.mock.restore();
  });

  it("tells the requester about a staff message even though the requester has not posted", async () => {
    setup(["STAFF1"], { id: "EVT1", title: "Baptism", requestedBy: "REQ1", approvalStatus: "pending" });
    await NotificationHelper.checkShouldNotify(conversation, message, "STAFF1");
    assert.deepEqual(calls(), [{ people: ["REQ1"], contentType: "eventRequest", contentId: "EVT1", message: "New message: Baptism (event request)", link: "/mobile/myRequests?request=EVT1" }]);
  });

  it("sends the requester's reply to the staff who joined the thread, with the B1 Admin link", async () => {
    setup(["STAFF1", "REQ1"], { id: "EVT1", title: "Baptism", requestedBy: "REQ1", approvalStatus: "pending" });
    await NotificationHelper.checkShouldNotify(conversation, message, "REQ1");
    assert.deepEqual(calls(), [{ people: ["STAFF1"], contentType: "eventRequest", contentId: "EVT1", message: "New message: Baptism (event request)", link: "https://admin.example.org/calendars/approvals?request=EVT1" }]);
  });

  it("includes whoever decided the request, even if they never posted", async () => {
    setup(["REQ1"], { id: "EVT1", title: "Baptism", requestedBy: "REQ1", approvalStatus: "approved", resolvedBy: "STAFF2" });
    await NotificationHelper.checkShouldNotify(conversation, message, "REQ1");
    assert.deepEqual(calls().map((c) => c.people), [["STAFF2"]]);
  });

  it("notifies nobody when the requester writes first on a request no one has picked up", async () => {
    setup(["REQ1"], { id: "EVT1", title: "Baptism", requestedBy: "REQ1", approvalStatus: "pending" });
    await NotificationHelper.checkShouldNotify(conversation, message, "REQ1");
    assert.equal(createNotificationsSpy.mock.callCount(), 0);
  });

  it("notifies the other staff and the requester when a second staff member posts", async () => {
    setup(["STAFF1", "STAFF2"], { id: "EVT1", title: "Baptism", requestedBy: "REQ1", approvalStatus: "pending" });
    await NotificationHelper.checkShouldNotify(conversation, message, "STAFF2");
    assert.deepEqual(calls().map((c) => c.people), [["REQ1"], ["STAFF1"]]);
  });

  it("does nothing when the event is gone", async () => {
    setup(["STAFF1"], null);
    await NotificationHelper.checkShouldNotify(conversation, message, "STAFF1");
    assert.equal(createNotificationsSpy.mock.callCount(), 0);
  });
});

// ChurchAppsSupport#1811: a note on a task reaches its assignee even if they have not written in the thread.
describe("NotificationHelper.checkShouldNotify task note recipients", () => {
  let createNotificationsSpy: Mock<typeof NotificationHelper.createNotifications>;
  const message = { id: "MSG1", churchId: "CHU1", conversationId: "CONV1" } as Message;
  const conv = (contentType: string): Conversation => ({ id: "CONV1", churchId: "CHU1", contentType, contentId: "TASK1", title: "Task #TASK1 Notes" });

  // entries: [personId, messageType, content?] in time order
  const setup = (entries: [string, string, string?][], task: Record<string, unknown> | null) => {
    NotificationHelper.init(asRepos({
      message: { loadLatestPerPerson: mock.fn(async () => entries.map(([personId, messageType, content], i) => ({ personId, messageType, content, timeSent: new Date(2026, 10, i + 1) }))) },
      device: { loadForPerson: mock.fn(async (): Promise<Device[]> => []) }
    }));
    loadTaskMock.mock.mockImplementation(async () => task);
  };
  const people = () => createNotificationsSpy.mock.calls.map((c) => [...c.arguments[0]].sort());

  beforeEach(() => {
    createNotificationsSpy = mock.method(NotificationHelper, "createNotifications", async (): Promise<Notification[]> => []);
    loadGroupMemberPersonIdsMock.mock.resetCalls();
    loadGroupMemberPersonIdsMock.mock.mockImplementation(async () => []);
  });

  afterEach(() => {
    createNotificationsSpy.mock.restore();
    loadTaskMock.mock.mockImplementation(async () => null);
  });

  it("notifies a person assignee who has never posted on the task", async () => {
    setup([["ADMIN1", "comment"]], { id: "TASK1", title: "Call Donald", assignedToType: "person", assignedToId: "ASSIGNEE1", createdById: "ADMIN1" });
    await NotificationHelper.checkShouldNotify(conv("task"), message, "ADMIN1");
    assert.deepEqual(people(), [["ASSIGNEE1"]]);
  });

  it("notifies the assignee of a workflow card", async () => {
    setup([["ADMIN1", "comment"]], { id: "TASK1", title: "Follow up", assignedToType: "person", assignedToId: "ASSIGNEE1" });
    await NotificationHelper.checkShouldNotify(conv("workflowCard"), message, "ADMIN1");
    assert.deepEqual(people(), [["ASSIGNEE1"]]);
  });

  it("notifies every member of an assigned group except the sender, alongside existing subscribers", async () => {
    setup([["OTHER1", "comment"], ["ADMIN1", "comment"]], { id: "TASK1", title: "Setup", assignedToType: "group", assignedToId: "GRP1" });
    loadGroupMemberPersonIdsMock.mock.mockImplementation(async () => ["MEM1", "MEM2", "ADMIN1", "OTHER1"]);
    await NotificationHelper.checkShouldNotify(conv("task"), message, "ADMIN1");
    assertCalledWith(loadGroupMemberPersonIdsMock, "CHU1", "GRP1");
    assert.deepEqual(people(), [["MEM1", "MEM2", "OTHER1"]]);
  });

  it("does not notify an assignee who turned notifications off for the thread", async () => {
    setup([["ASSIGNEE1", "subscription", "off"], ["ADMIN1", "comment"]], { id: "TASK1", title: "Call Donald", assignedToType: "person", assignedToId: "ASSIGNEE1" });
    await NotificationHelper.checkShouldNotify(conv("task"), message, "ADMIN1");
    assert.equal(createNotificationsSpy.mock.callCount(), 0);
  });

  it("does not notify the assignee about their own note, nor add the task's creator", async () => {
    setup([["ASSIGNEE1", "comment"]], { id: "TASK1", title: "Join request", assignedToType: "person", assignedToId: "ASSIGNEE1", createdByType: "person", createdById: "MEMBER1" });
    await NotificationHelper.checkShouldNotify(conv("task"), message, "ASSIGNEE1");
    assert.equal(createNotificationsSpy.mock.callCount(), 0);
  });

  it("still notifies subscribers when the task cannot be loaded", async () => {
    setup([["OTHER1", "comment"], ["ADMIN1", "comment"]], null);
    await NotificationHelper.checkShouldNotify(conv("task"), message, "ADMIN1");
    assert.deepEqual(people(), [["OTHER1"]]);
  });
});

// ChurchAppsSupport#1811: the "new task" alert and the task's notes share contentType task + the task id.
describe("NotificationHelper.createNotifications task unread rule", () => {
  let peopleInChurchSpy: Mock<typeof NotificationHelper.peopleInChurch>;
  let attemptSpy: Mock<typeof NotificationHelper.attemptDeliveryWithEscalation>;
  const unread = (message: string, contentType = "task"): Notification => ({ id: "OLD1", churchId: "CHU1", personId: "PER1", contentType, contentId: "TASK1", isNew: true, message });
  const run = async (existing: Notification[], message: string, contentType = "task") => {
    NotificationHelper.init(asRepos({
      notification: {
        loadExistingUnread: mock.fn(async (): Promise<Notification[]> => existing),
        save: mock.fn(async (n: Notification) => ({ ...n, id: n.id || "NEW1" }))
      }
    }));
    return NotificationHelper.createNotifications(["PER1"], "CHU1", contentType, "TASK1", message, undefined, "ADMIN1");
  };

  beforeEach(() => {
    peopleInChurchSpy = mock.method(NotificationHelper, "peopleInChurch", async (_churchId: string, ids: string[]) => ids);
    attemptSpy = mock.method(NotificationHelper, "attemptDeliveryWithEscalation", async () => "socket");
  });

  afterEach(() => {
    peopleInChurchSpy.mock.restore();
    attemptSpy.mock.restore();
  });

  it("only delivers new alerts to church members without an unread alert of the same kind", async () => {
    peopleInChurchSpy.mock.mockImplementation(async () => ["PER1", "PER2", "PER3"]);
    const existing = [unread("New Assignment: Greeter"), { ...unread("New message: Greeter"), personId: "PER2" }];
    const save = mock.fn(async (n: Notification) => ({ ...n, id: n.personId }));
    NotificationHelper.init(asRepos({ notification: { loadExistingUnread: async () => existing, save } }));

    const result = await NotificationHelper.createNotifications(
      ["PER3", "OUTSIDE", "PER1", "PER2"], "CHU1", "task", "TASK1", "Volunteer Requests: Greeter", "/task", "ADMIN1"
    );

    assert.deepEqual(result.map(n => n.personId), ["PER3", "PER2"]);
    assert.equal(save.mock.callCount(), 4);
    assert.deepEqual(attemptSpy.mock.calls.map(({ arguments: args }) => [args[1], args[3], args[7]]), [
      ["PER3", "New Plan Assignment", { innerType: "task", innerId: "TASK1", link: "/task" }],
      ["PER2", "New Plan Assignment", { innerType: "task", innerId: "TASK1", link: "/task" }]
    ]);
  });

  it("lets a note through when the only unread row is the assignment alert", async () => {
    assert.equal((await run([unread("New Assignment: Call Donald")], "New message: Call Donald Notes")).length, 1);
  });

  it("lets the assignment alert through when a note is already unread", async () => {
    assert.equal((await run([unread("New message: Call Donald Notes")], "New Assignment: Call Donald")).length, 1);
  });

  it("still shares one unread row between several notes", async () => {
    assert.equal((await run([unread("New message: Call Donald Notes")], "New message: Call Donald Notes")).length, 0);
  });

  it("leaves other content types unchanged", async () => {
    assert.equal((await run([unread("Something else", "group")], "New message: Youth", "group")).length, 0);
  });
});
