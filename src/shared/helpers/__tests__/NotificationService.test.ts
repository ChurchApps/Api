import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import { assertCalledWith } from "../../../__tests__/assertHelpers.js";
import { NotificationService } from "../NotificationService";

describe("NotificationService", () => {
  beforeEach(() => {
    NotificationService.register(null);
  });

  it("throws if used before registration", async () => {
    await assert.rejects(
      NotificationService.createNotifications(["p1"], "c1", "test", "x", "hi"),
      (e: Error) => /not initialized/i.test(e.message)
    );
  });

  it("delegates to the registered impl with the same arguments", async () => {
    const impl = mock.fn(async (..._args: unknown[]) => "ok");
    NotificationService.register(impl);

    const result = await NotificationService.createNotifications(
      ["p1", "p2"],
      "church1",
      "groupJoinRequest",
      "req1",
      "hello",
      "/groups/g1",
      "personA"
    );

    assertCalledWith(impl, ["p1", "p2"], "church1", "groupJoinRequest", "req1", "hello", "/groups/g1", "personA", undefined);
    assert.equal(result, "ok");
  });

  it("forwards the optional 8th options argument through to the registered impl", async () => {
    const impl = mock.fn(async (..._args: unknown[]) => "ok");
    NotificationService.register(impl);
    const options = { category: "serving_schedule", deliveryStartLevel: 2, emailImmediate: true, emailByPerson: { p1: { subject: "s", html: "h" } } };

    await NotificationService.createNotifications(["p1"], "church1", "plan", "min1", "hello", undefined, undefined, options);

    assertCalledWith(impl, ["p1"], "church1", "plan", "min1", "hello", undefined, undefined, options);
  });

  it("propagates rejections from the registered impl", async () => {
    const impl = mock.fn(async (..._args: unknown[]) => { throw new Error("boom"); });
    NotificationService.register(impl);

    await assert.rejects(
      NotificationService.createNotifications(["p1"], "c1", "t", "i", "m"),
      (e: Error) => e.message.includes("boom")
    );
  });
});
