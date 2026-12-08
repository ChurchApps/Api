import { describe, it, mock } from "node:test";
import { assertCalledWithMatching } from "../../../__tests__/assertHelpers.js";

// Jest mocked stripe globally (src/test-setup.ts); node:test has none, so stub the constructor here.
mock.module("stripe", { exports: { default: mock.fn(function () { return {}; }) } });

const { StripeHelper } = await import("../StripeHelper.js");

describe("StripeHelper.logEvent", () => {
  it("does not throw when outcome is missing", async () => {
    const save = mock.fn(async (row: unknown) => row);
    await StripeHelper.logEvent("CHU1", { id: "evt_1", type: "charge.failed" }, {
      status: "failed",
      failure_message: "card_declined",
      created: 1700000000,
      customer: "cus_1"
    }, { eventLog: { save } });
    assertCalledWithMatching(save, {
      churchId: "CHU1",
      message: "card_declined",
      status: "failed"
    });
  });
});
