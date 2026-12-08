import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { assertObjectContains, objectContains } from "../../../../__tests__/assertHelpers.js";

const axiosMock = { get: mock.fn() };
mock.module("axios", { exports: { default: axiosMock } });

const { PodcastFeedError, PodcastFeedHelper } = await import("../PodcastFeedHelper.js");
const { UrlValidator } = await import("../../../../shared/webhooks/UrlValidator.js");

const FEED_XML = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" xmlns:content="http://purl.org/rss/1.0/modules/content/">
  <channel>
    <title>Grace Community Podcast</title>
    <description>Weekly conversations from Grace Community Church.</description>
    <link>https://grace.example.com</link>
    <itunes:author>Donald Clark</itunes:author>
    <itunes:image href="https://cdn.example.com/artwork.png"/>
    <item>
      <title>Walking Through Ruth</title>
      <description><![CDATA[<p>Donald Clark &amp; Sarah Miller open the book of Ruth.</p><p>Show notes at https://grace.example.com/ruth</p>]]></description>
      <enclosure url="https://cdn.example.com/audio/ep-2.mp3" length="3622261" type="audio/mpeg"/>
      <guid isPermaLink="false">ep-2-guid</guid>
      <pubDate>Sat, 05 Sep 2026 12:00:00 GMT</pubDate>
      <itunes:duration>00:47:33</itunes:duration>
      <itunes:episode>2</itunes:episode>
      <itunes:image href="https://cdn.example.com/ep-2.png"/>
    </item>
    <item>
      <title>Welcome to the Podcast</title>
      <itunes:summary>Our very first episode.</itunes:summary>
      <enclosure url="https://cdn.example.com/audio/ep-1.mp3" length="100" type="audio/mpeg"/>
      <guid>ep-1-guid</guid>
      <pubDate>Sat, 29 Aug 2026 12:00:00 GMT</pubDate>
      <itunes:duration>1800</itunes:duration>
      <itunes:episode>1</itunes:episode>
    </item>
    <item>
      <title>Blog post without audio</title>
      <link>https://grace.example.com/blog/1</link>
      <pubDate>not a date</pubDate>
      <itunes:duration>12:05</itunes:duration>
    </item>
  </channel>
</rss>`;

const okResponse = (data: string) => ({ status: 200, data, headers: {} });

describe("PodcastFeedHelper", () => {
  beforeEach(() => {
    axiosMock.get = mock.fn();
    PodcastFeedHelper.clearCache();
    mock.method(UrlValidator, "resolvesToPrivate", async (host: string) => host.endsWith(".internal-only.test"));
  });

  afterEach(() => { mock.restoreAll(); });

  describe("parse", () => {
    it("normalizes channel and episode fields from an iTunes-style feed", () => {
      const feed = PodcastFeedHelper.parse(FEED_XML);
      assert.equal(feed.title, "Grace Community Podcast");
      assert.equal(feed.author, "Donald Clark");
      assert.equal(feed.image, "https://cdn.example.com/artwork.png");
      assert.equal(feed.episodes.length, 3);

      const [ruth, first, blog] = feed.episodes;
      assertObjectContains(ruth, { guid: "ep-2-guid", title: "Walking Through Ruth", audioUrl: "https://cdn.example.com/audio/ep-2.mp3", audioType: "audio/mpeg", duration: 2853, episodeNumber: 2, image: "https://cdn.example.com/ep-2.png" });
      assert.equal(ruth.pubDate, "2026-09-05T12:00:00.000Z");
      assert.equal(ruth.description, "Donald Clark & Sarah Miller open the book of Ruth.\n\nShow notes at https://grace.example.com/ruth");

      assertObjectContains(first, { title: "Welcome to the Podcast", description: "Our very first episode.", duration: 1800, episodeNumber: 1 });
      assert.equal(first.image, "https://cdn.example.com/artwork.png");

      assertObjectContains(blog, { audioUrl: "", pubDate: "", duration: 725, episodeNumber: null, guid: "https://grace.example.com/blog/1" });
    });

    it("rejects XML that is not an RSS channel", () => {
      assert.throws(() => PodcastFeedHelper.parse("<feed xmlns=\"http://www.w3.org/2005/Atom\"><title>Atom</title></feed>"), PodcastFeedError);
      assert.throws(() => PodcastFeedHelper.parse("<html><body>Not a feed</body></html>"), (e: Error) => e.message.includes("not an RSS podcast feed"));
    });
  });

  describe("validateUrl", () => {
    it("accepts public http(s) hosts", async () => {
      assert.equal(await PodcastFeedHelper.validateUrl("https://feeds.example.com/podcast.xml"), null);
      assert.equal(await PodcastFeedHelper.validateUrl("http://feeds.example.com/podcast.xml"), null);
    });

    it("rejects non-http schemes, loopback, private and metadata addresses", async () => {
      assert.match(await PodcastFeedHelper.validateUrl("ftp://feeds.example.com/podcast.xml"), /http/);
      assert.equal(await PodcastFeedHelper.validateUrl("not a url"), "Invalid feed URL");
      assert.equal(await PodcastFeedHelper.validateUrl("http://localhost:8084/content/sermons/rss/CHU1"), "Feed URL host is not allowed");
      assert.equal(await PodcastFeedHelper.validateUrl("http://127.0.0.1/feed"), "Feed URL host is not allowed");
      assert.equal(await PodcastFeedHelper.validateUrl("http://10.0.0.5/feed"), "Feed URL host is not allowed");
      assert.equal(await PodcastFeedHelper.validateUrl("http://169.254.169.254/latest/meta-data"), "Feed URL host is not allowed");
      assert.equal(await PodcastFeedHelper.validateUrl("https://db.internal-only.test/feed"), "Feed URL resolves to a private address");
    });
  });

  describe("load", () => {
    it("fetches, parses and caches the feed for repeat requests", async () => {
      axiosMock.get.mock.mockImplementation(async () => okResponse(FEED_XML));
      const first = await PodcastFeedHelper.load("https://feeds.example.com/podcast.xml");
      const second = await PodcastFeedHelper.load("https://feeds.example.com/podcast.xml");
      assert.equal(first.episodes[0].title, "Walking Through Ruth");
      assert.equal(second, first);
      assert.equal(axiosMock.get.mock.callCount(), 1);
      assertObjectContains(axiosMock.get.mock.calls[0].arguments[1], { timeout: 8000, maxRedirects: 0, responseType: "text" });
    });

    it("refuses to fetch blocked hosts without making a request", async () => {
      await assert.rejects(PodcastFeedHelper.load("http://192.168.1.10/feed.xml"), (e) => objectContains(e, { status: 400, message: "Feed URL host is not allowed" }));
      assert.equal(axiosMock.get.mock.callCount(), 0);
    });

    it("follows a public redirect but stops at a redirect into a private host", async () => {
      axiosMock.get.mock.mockImplementationOnce(async () => ({ status: 301, data: "", headers: { location: "https://cdn.example.com/podcast.xml" } }), 0);
      axiosMock.get.mock.mockImplementationOnce(async () => okResponse(FEED_XML), 1);
      const feed = await PodcastFeedHelper.load("https://feeds.example.com/podcast.xml");
      assert.equal(feed.title, "Grace Community Podcast");
      assert.equal(axiosMock.get.mock.calls[1].arguments[0], "https://cdn.example.com/podcast.xml");

      PodcastFeedHelper.clearCache();
      axiosMock.get = mock.fn();
      axiosMock.get.mock.mockImplementationOnce(async () => ({ status: 302, data: "", headers: { location: "http://169.254.169.254/latest/meta-data" } }));
      await assert.rejects(PodcastFeedHelper.load("https://feeds.example.com/other.xml"), (e) => objectContains(e, { status: 400 }));
      assert.equal(axiosMock.get.mock.callCount(), 1);
    });

    it("reports unreachable feeds as a 502 and unparseable bodies as a 422", async () => {
      axiosMock.get.mock.mockImplementationOnce(async () => { throw new Error("ECONNRESET"); });
      await assert.rejects(PodcastFeedHelper.load("https://feeds.example.com/down.xml"), (e) => objectContains(e, { status: 502 }));
      axiosMock.get.mock.mockImplementationOnce(async () => okResponse("<html><body>oops</body></html>"));
      await assert.rejects(PodcastFeedHelper.load("https://feeds.example.com/html.xml"), (e) => objectContains(e, { status: 422 }));
    });
  });
});
