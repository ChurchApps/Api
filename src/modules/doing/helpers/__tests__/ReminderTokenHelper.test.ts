import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
mock.module("../../../../shared/helpers/Environment.js", { exports: { Environment: { jwtSecret: "test-secret" } } });

const { ReminderTokenHelper } = await import("../ReminderTokenHelper.js");

describe("ReminderTokenHelper", () => {
  it("round-trips a valid token", () => {
    const token = ReminderTokenHelper.create("a1", "c1", "accept", new Date(Date.now() + 86400000));
    assert.deepEqual(ReminderTokenHelper.verify(token), { assignmentId: "a1", churchId: "c1", action: "accept" });
  });

  it("signs the optional request identity while preserving legacy token support", () => {
    const request = { personId: "p1", positionId: "pos1", planId: "plan1", serviceDate: "2030-04-07" };
    const token = ReminderTokenHelper.create("a1", "c1", "accept", new Date(Date.now() + 86400000), request);
    assert.deepEqual(ReminderTokenHelper.verify(token)?.request, request);
  });

  it("rejects an expired token", () => {
    const token = ReminderTokenHelper.create("a1", "c1", "decline", new Date(Date.now() - 1000));
    assert.equal(ReminderTokenHelper.verify(token), null);
  });

  it("rejects a tampered signature", () => {
    const token = ReminderTokenHelper.create("a1", "c1", "accept", new Date(Date.now() + 86400000));
    const last = token.slice(-1);
    const tampered = token.slice(0, -1) + (last === "A" ? "B" : "A"); // same length, wrong sig
    assert.equal(ReminderTokenHelper.verify(tampered), null);
  });

  it("rejects malformed input", () => {
    assert.equal(ReminderTokenHelper.verify(undefined), null);
    assert.equal(ReminderTokenHelper.verify("garbage"), null);
    assert.equal(ReminderTokenHelper.verify("a.b.c"), null);
  });
});
