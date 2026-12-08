import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type express from "express";
import { assertCalledWith } from "../../../../__tests__/assertHelpers.js";

class PodcastFeedError extends Error { constructor(message: string, public status: number) { super(message); } }
const PodcastFeedHelper = { load: mock.fn(async (_url: string): Promise<unknown> => undefined) };
mock.module("../ContentBaseController.js", { exports: { ContentBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../helpers/PodcastFeedHelper.js", { exports: { PodcastFeedError, PodcastFeedHelper } });

const { PodcastController } = await import("../PodcastController.js");

const run = async (query: express.Request["query"]) => {
  const controller = new PodcastController();
  Object.assign(controller, { actionWrapperAnon: (_req: express.Request, _res: express.Response, action: () => unknown) => action() });
  return controller.feed({ query } as express.Request, {} as express.Response);
};

describe("PodcastController.feed", () => {
  beforeEach(() => { PodcastFeedHelper.load = mock.fn(async (_url: string): Promise<unknown> => undefined); });

  it("returns the normalized feed for a url", async () => {
    PodcastFeedHelper.load.mock.mockImplementation(async () => ({ title: "Grace Community Podcast", episodes: [] }));
    const result = await run({ url: " https://feeds.example.com/podcast.xml " });
    assertCalledWith(PodcastFeedHelper.load, "https://feeds.example.com/podcast.xml");
    assert.deepEqual(result, { title: "Grace Community Podcast", episodes: [] });
  });

  it("requires a url", async () => {
    assert.deepEqual(await run({}), { obj: { error: "A feed url is required" }, status: 400 });
    assert.deepEqual(await run({ url: ["a", "b"] }), { obj: { error: "A feed url is required" }, status: 400 });
    assert.equal(PodcastFeedHelper.load.mock.callCount(), 0);
  });

  it("maps feed errors to their status and message", async () => {
    PodcastFeedHelper.load.mock.mockImplementation(async () => { throw new PodcastFeedError("Feed URL host is not allowed", 400); });
    assert.deepEqual(await run({ url: "http://localhost/feed" }), { obj: { error: "Feed URL host is not allowed" }, status: 400 });
    PodcastFeedHelper.load.mock.mockImplementation(async () => { throw new PodcastFeedError("Unable to load the podcast feed", 502); });
    assert.deepEqual(await run({ url: "https://feeds.example.com/down.xml" }), { obj: { error: "Unable to load the podcast feed" }, status: 502 });
  });

  it("lets unexpected errors bubble to the action wrapper", async () => {
    PodcastFeedHelper.load.mock.mockImplementation(async () => { throw new Error("boom"); });
    await assert.rejects(run({ url: "https://feeds.example.com/podcast.xml" }), /boom/);
  });
});
