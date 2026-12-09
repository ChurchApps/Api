import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";

const axiosMock = { get: mock.fn() };
mock.module("youtube-captions-scraper", { exports: { getSubtitles: mock.fn() } });
mock.module("../../../../shared/helpers/Environment.js", { exports: { Environment: { youTubeApiKey: "test" } } });
mock.module("axios", { exports: { default: axiosMock, get: axiosMock.get } });

const { YouTubeHelper } = await import("../YouTubeHelper.js");

describe("YouTubeHelper.getVideoPage", () => {
  beforeEach(() => { axiosMock.get = mock.fn(); });

  it("decodes HTML entities the search feed puts in titles and descriptions", async () => {
    axiosMock.get.mock.mockImplementationOnce(async () => ({
      data: {
        items: [
          {
            id: { videoId: "abc123" },
            snippet: {
              title: "Plan Your Sunday &amp; More",
              description: "Pastor&#39;s &quot;Q&amp;A&quot; &lt;live&gt; &#x2014; &amp;amp;",
              publishedAt: "2026-10-01T00:00:00Z",
              thumbnails: {}
            }
          }
        ]
      }
    }));
    const result = await YouTubeHelper.getVideoPage("CHU00000001", "UC123", "");
    assert.equal(result.sermons[0].title, "Plan Your Sunday & More");
    assert.equal(result.sermons[0].description, "Pastor's \"Q&A\" <live> — &amp;");
  });
});

describe("YouTubeHelper.getSermon", () => {
  beforeEach(() => { axiosMock.get = mock.fn(); });

  it("falls back to the high thumbnail when the video has no maxres one", async () => {
    axiosMock.get.mock.mockImplementationOnce(async () => ({
      data: {
        items: [
          {
            snippet: {
              title: "Sunday Livestream",
              description: "",
              publishedAt: "2025-12-07T15:00:00Z",
              thumbnails: { high: { url: "https://i.ytimg.com/vi/jxDp_dDYlHg/hqdefault.jpg" } }
            },
            contentDetails: { duration: "PT45M30S" }
          }
        ]
      }
    }));
    const result = await YouTubeHelper.getSermon("jxDp_dDYlHg");
    assert.equal(result.thumbnail, "https://i.ytimg.com/vi/jxDp_dDYlHg/hqdefault.jpg");
  });
});
