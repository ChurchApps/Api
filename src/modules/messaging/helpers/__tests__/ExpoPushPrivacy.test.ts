import assert from "node:assert/strict";
import { test } from "node:test";
import { ExpoPushHelper } from "../ExpoPushHelper.js";

test("invalid push destinations stay out of notification logs", async (t) => {
  const output: unknown[][] = [];
  t.mock.method(console, "error", (...args: unknown[]) => output.push(args));
  const tokens = ["invalid-device-private-value"];
  await ExpoPushHelper.sendBulkMessages(tokens, "title", "body");
  const result = await ExpoPushHelper.sendBulkTypedMessages(tokens, "title", "body", "test", "id");
  assert.equal(result[0].status, "error");
  assert.equal(output.length, 2);
  assert.ok(!JSON.stringify(output).includes(tokens[0]));
});
