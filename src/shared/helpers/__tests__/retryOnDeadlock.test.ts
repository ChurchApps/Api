import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { retryOnDeadlock } from "../retryOnDeadlock";

describe("retryOnDeadlock", () => {
  it("returns on the first success", async () => {
    assert.equal(await retryOnDeadlock(async () => "ok"), "ok");
  });

  it("retries ER_LOCK_DEADLOCK then succeeds", async () => {
    let n = 0;
    const result = await retryOnDeadlock(async () => {
      n += 1;
      if (n < 3) {
        const e: Error & { code?: string } = new Error("Deadlock found when trying to get lock");
        e.code = "ER_LOCK_DEADLOCK";
        throw e;
      }
      return "saved";
    });
    assert.equal(result, "saved");
    assert.equal(n, 3);
  });

  it("does not retry other errors", async () => {
    const e: Error & { code?: string } = new Error("Unknown column");
    e.code = "ER_BAD_FIELD_ERROR";
    await assert.rejects(retryOnDeadlock(async () => { throw e; }), (err) => err === e);
  });
});
