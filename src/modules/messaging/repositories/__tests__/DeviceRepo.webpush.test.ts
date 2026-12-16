import assert from "node:assert/strict";
import { test } from "node:test";
import { DeviceRepo } from "../DeviceRepo.js";

test("web push token parsing accepts stored endpoints and rejects malformed tokens", () => {
  assert.deepEqual(DeviceRepo.parseWebPush('webpush:{"endpoint":"https://push.example/a","keys":{"p256dh":"p","auth":"a"}}'), { endpoint: "https://push.example/a", keys: { p256dh: "p", auth: "a" } });
  assert.equal(DeviceRepo.parseWebPush("webpush:not-json"), undefined);
  assert.equal(DeviceRepo.parseWebPush("fcm-token"), undefined);
});

test("web push reads deduplicate endpoints and preserve non-web-push tokens", () => {
  const first = { id: "one", fcmToken: 'webpush:{"endpoint":"https://push.example/a","keys":{"p256dh":"1"}}' };
  const duplicate = { id: "two", fcmToken: 'webpush:{"endpoint":"https://push.example/a","keys":{"p256dh":"2"}}' };
  const other = { id: "three", fcmToken: "ExponentPushToken[x]" };
  assert.deepEqual(DeviceRepo.deduplicateWebPush([first, duplicate, other]), [first, other]);
});
