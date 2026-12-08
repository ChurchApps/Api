import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SecurityCodeHelper } from "../SecurityCodeHelper.js";

describe("SecurityCodeHelper.generate", () => {
  it("produces 4-char codes from the unambiguous no-vowel alphabet", () => {
    for (let i = 0; i < 500; i++) {
      const code = SecurityCodeHelper.generate();
      assert.equal(code.length, 4);
      assert.match(code, /^[23456789BCDFGHJKLMNPQRSTVWXYZ]{4}$/);
      assert.doesNotMatch(code, /[AEIOU01]/);
    }
  });
});
