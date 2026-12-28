import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import { OAuth1Helper } from "../OAuth1Helper.js";
import { YouTubeCaptions } from "../YouTubeCaptions.js";

describe("OAuth1Helper", () => {
  it("signs the published OAuth 1.0a photo example", () => {
    // https://oauth.net/core/1.0a/#sig_base_example
    const header = OAuth1Helper.authorizationHeader(
      { url: "http://photos.example.net/photos?file=vacation.jpg&size=original", method: "GET" },
      { key: "dpf43f3p2l4k3l03", secret: "kd94hf93k423kf44" },
      { key: "nnch734d00sl2jdk", secret: "pfkkdhi9sl3r4s00" },
      "kllo9940pd9333jh",
      1191242096
    );
    assert.match(header, /^OAuth oauth_consumer_key="dpf43f3p2l4k3l03", /);
    assert.match(header, /oauth_signature="tR3%2BTy81lMeYAr%2FFid0kMTYa%2FWM%3D"/);
    assert.ok(!header.includes("vacation"));
  });

  it("sends oauth extras such as the callback in the header", () => {
    const header = OAuth1Helper.authorizationHeader({ url: "https://a.example/token", method: "POST", data: { oauth_callback: "https://b.example/x?y=1" } }, { key: "k", secret: "s" });
    assert.match(header, /oauth_callback="https%3A%2F%2Fb.example%2Fx%3Fy%3D1"/);
    assert.ok(!header.includes("oauth_token="));
  });
});

describe("YouTubeCaptions", () => {
  afterEach(() => mock.restoreAll());

  it("reads the written English captions as plain text", async () => {
    const tracks = [{ vssId: "a.en", baseUrl: "https://t.example/auto" }, { vssId: ".en", baseUrl: "https://t.example/written" }];
    const transcript = "<?xml version=\"1.0\" encoding=\"utf-8\" ?><transcript><text start=\"0\" dur=\"1\">Hello &amp;amp; welcome</text><text start=\"1\" dur=\"1\">it&amp;#39;s &lt;i&gt;good&lt;/i&gt;</text></transcript>";
    const urls: string[] = [];
    mock.method(globalThis, "fetch", async (url: string) => {
      urls.push(url);
      return new Response(url.includes("watch") ? `{"captionTracks":${JSON.stringify(tracks)},"x":1}` : transcript);
    });
    assert.deepEqual(await YouTubeCaptions.load("abc"), ["Hello & welcome", "it's good"]);
    assert.equal(urls[1], "https://t.example/written");
  });

  it("says when a video has no captions", async () => {
    mock.method(globalThis, "fetch", async () => new Response("<html></html>"));
    await assert.rejects(YouTubeCaptions.load("abc"), /Could not find captions/);
  });
});
