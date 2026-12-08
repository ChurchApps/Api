import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import { assertObjectContains } from "../../../__tests__/assertHelpers.js";

mock.module("../MailchimpConnector.js", { exports: { MailchimpConnector: {} } });

const { WebhookDeliveryWorker } = await import("../WebhookDeliveryWorker.js");

describe("WebhookDeliveryWorker.process", () => {
  // jest.restoreAllMocks(); mock.restoreAll() would also undo the module mock.
  let attempt: ReturnType<typeof mock.method> | undefined;
  afterEach(() => attempt?.mock.restore());

  it("skips deliveries another run has already claimed", async () => {
    attempt = mock.method(WebhookDeliveryWorker, "attempt", async () => true);
    const repos = {
      webhookDelivery: {
        loadDuePending: mock.fn(async () => [{ id: "D1", churchId: "C", webhookId: "W" }, { id: "D2", churchId: "C", webhookId: "W" }]),
        claim: mock.fn(async (id: string) => id === "D2"),
        update: mock.fn()
      },
      webhook: { load: mock.fn(async () => ({ id: "W", churchId: "C", active: true })) }
    };
    await WebhookDeliveryWorker.process(repos as never);
    assert.equal(attempt.mock.callCount(), 1);
    assertObjectContains(attempt.mock.calls[0].arguments[2], { id: "D2" });
  });
});
