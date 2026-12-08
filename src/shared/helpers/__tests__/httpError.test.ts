import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { statusFromError } from "../httpError.js";

describe("statusFromError", () => {
  it("uses statusCode, then status, then axios response.status", () => {
    assert.equal(statusFromError({ statusCode: 429 }), 429);
    assert.equal(statusFromError({ status: 404 }), 404);
    assert.equal(statusFromError({ response: { status: 400 } }), 400);
  });

  it("maps unknown errors to 500", () => {
    assert.equal(statusFromError(new Error("Deadlock found")), 500);
    assert.equal(statusFromError({}), 500);
    assert.equal(statusFromError({ status: 200 }), 500);
  });
});
