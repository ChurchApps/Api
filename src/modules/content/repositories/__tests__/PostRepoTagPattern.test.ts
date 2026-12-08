import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";

mock.module("../../db/index.js", { exports: { getDb: mock.fn() } });
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: { shortId: () => "gen_id" } } });

const { PostRepo } = await import("../PostRepo.js");

// Mirrors MySQL REGEXP closely enough for these cases: [[:space:]] becomes \s.
const matches = (tags: string, tag: string) => new RegExp(PostRepo.tagPattern(tag).replace(/\[\[:space:\]\]/g, "\\s"), "i").test(tags);

describe("PostRepo.tagPattern", () => {
  it("matches a whole tag anywhere in the comma-separated list", () => {
    assert.equal(matches("art", "art"), true);
    assert.equal(matches("music, art", "art"), true);
    assert.equal(matches("art,heart", "art"), true);
  });

  it("does not match a tag that only contains the word", () => {
    assert.equal(matches("heart, music", "art"), false);
    assert.equal(matches("artsy", "art"), false);
  });

  it("escapes regex characters in the tag", () => {
    assert.equal(matches("c++, music", "c++"), true);
    assert.equal(matches("cxx", "c.x"), false);
  });
});
