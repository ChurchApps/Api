import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import type { PraiseChartsItem } from "../PraiseChartsHelper.js";

mock.module("../../../../shared/helpers/Environment.js", { exports: { Environment: { praiseChartsConsumerKey: "k", praiseChartsConsumerSecret: "s" } } });
mock.module("../../../../shared/infrastructure/index.js", { exports: { RepoManager: { getRepos: mock.fn(async () => ({})) } } });

const { PraiseChartsHelper } = await import("../PraiseChartsHelper.js");

const items = [
  { id: "1", details: { title: "Goodness Of God", artists: { names: "Bethel Music" }, lyrics: "" } },
  { id: "2", details: { title: "This Is Amazing Grace", artists: { names: "Phil Wickham" }, lyrics: "" } }
];

describe("PraiseChartsHelper.findBestMatch title threshold", () => {
  beforeEach(() => {
    mock.method(global, "fetch", async () => ({ ok: true, json: async () => ({ arrangements: { items } }) }));
    mock.method(PraiseChartsHelper, "convertItemToSongDetail", (item: PraiseChartsItem) => ({ praiseChartsId: item.id, title: item.details.title, artist: item.details.artists.names }) as never);
  });
  afterEach(() => mock.restoreAll());

  it("rejects a result whose title barely overlaps the search", async () => {
    assert.equal(await PraiseChartsHelper.findBestMatch("Mungu Ni Mwema God", "Local Choir"), null);
  });

  it("keeps a result that shares most title words", async () => {
    const match = await PraiseChartsHelper.findBestMatch("Amazing Grace", "Phil Wickham");
    assert.equal(match?.praiseChartsId, "2");
  });
});
