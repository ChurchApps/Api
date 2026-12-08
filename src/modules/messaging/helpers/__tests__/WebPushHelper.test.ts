import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";

// jest.mock("web-push") default export; its functions are recreated in beforeEach (mockReset).
const webpushMock = { sendNotification: mock.fn(), setVapidDetails: mock.fn() };

mock.module("web-push", { exports: { default: webpushMock } });

mock.module("../../../../shared/helpers/Environment.js", {
  exports: {
    Environment: {
      webPushPublicKey: "public-key",
      webPushPrivateKey: "private-key",
      webPushSubject: "mailto:test@example.com"
    }
  }
});

const { WebPushHelper, WEB_PUSH_PREFIX } = await import("../WebPushHelper.js");

describe("WebPushHelper", () => {
  beforeEach(() => {
    webpushMock.sendNotification = mock.fn();
    webpushMock.setVapidDetails = mock.fn();
  });

  it("classifies 410 responses as gone subscriptions", async () => {
    webpushMock.sendNotification.mock.mockImplementationOnce(async () => {
      throw {
        statusCode: 410,
        body: "Gone"
      };
    });

    const token = WEB_PUSH_PREFIX + JSON.stringify({
      endpoint: "https://fcm.googleapis.com/fcm/send/test-endpoint",
      keys: { p256dh: "p-key", auth: "a-key" }
    });

    const [result] = await WebPushHelper.sendBulkTypedMessages([token], "Title", "Body", "notification", "N1");

    assert.ok(webpushMock.setVapidDetails.mock.callCount() > 0);
    assert.equal(result.success, false);
    assert.equal(result.gone, true);
    assert.equal(result.retryable, false);
    assert.equal(result.diagnosticCode, "subscription-gone");
    assert.equal(result.endpointHost, "fcm.googleapis.com");
  });

  it("classifies 403 responses as VAPID mismatch/auth failures", async () => {
    webpushMock.sendNotification.mock.mockImplementationOnce(async () => {
      throw {
        statusCode: 403,
        body: "Forbidden"
      };
    });

    const token = WEB_PUSH_PREFIX + JSON.stringify({
      endpoint: "https://fcm.googleapis.com/fcm/send/test-endpoint",
      keys: { p256dh: "p-key", auth: "a-key" }
    });

    const [result] = await WebPushHelper.sendBulkTypedMessages([token], "Title", "Body", "notification", "N1");

    assert.equal(result.success, false);
    assert.equal(result.gone, false);
    assert.equal(result.retryable, false);
    assert.equal(result.statusCode, 403);
    assert.equal(result.diagnosticCode, "vapid-auth-failed");
  });

  it("classifies 503 responses as retryable provider failures", async () => {
    webpushMock.sendNotification.mock.mockImplementationOnce(async () => {
      throw {
        statusCode: 503,
        body: "Temporary failure"
      };
    });

    const token = WEB_PUSH_PREFIX + JSON.stringify({
      endpoint: "https://fcm.googleapis.com/fcm/send/test-endpoint",
      keys: { p256dh: "p-key", auth: "a-key" }
    });

    const [result] = await WebPushHelper.sendBulkTypedMessages([token], "Title", "Body", "notification", "N1");

    assert.equal(result.success, false);
    assert.equal(result.gone, false);
    assert.equal(result.retryable, true);
    assert.equal(result.statusCode, 503);
    assert.equal(result.diagnosticCode, "push-provider-server-error");
  });
});
