import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import { assertObjectContains, objectContains } from "../../../../__tests__/assertHelpers.js";

const axiosMock = { get: mock.fn() };
mock.module("@churchapps/apihelper", { exports: {} });
mock.module("../../../../shared/helpers/Environment.js", { exports: { Environment: { youVersionApiKey: "test" } } });
mock.module("axios", { exports: { default: axiosMock, get: axiosMock.get } });

const { YouVersionHelper } = await import("../YouVersionHelper.js");

describe("YouVersionHelper.cacheKey", () => {
  it("prefixes a numeric YouVersion id", () => {
    assert.equal(YouVersionHelper.cacheKey("111"), "YOUVERSION-111");
  });

  it("does not double-prefix", () => {
    assert.equal(YouVersionHelper.cacheKey("YOUVERSION-111"), "YOUVERSION-111");
  });
});

describe("YouVersionHelper.parseVersesFromHtml", () => {
  it("extracts verse numbers and text", () => {
    const html = '<span class="yv-v" v="1"></span><span class="yv-vlbl">1</span>In the beginning God created the heavens and the earth.<span class="yv-v" v="2"></span><span class="yv-vlbl">2</span>Now the earth was formless and empty.';
    assert.deepEqual(YouVersionHelper.parseVersesFromHtml(html), [
      { verseNumber: 1, text: "In the beginning God created the heavens and the earth." },
      { verseNumber: 2, text: "Now the earth was formless and empty." }
    ]);
  });

  it("keeps a space when HTML tags sit between words", () => {
    const html = '<span class="yv-v" v="105"></span><span class="yv-vlbl">105</span>Your word is a lamp for my feet,<br class="s1"/>a light on my path.';
    assert.deepEqual(YouVersionHelper.parseVersesFromHtml(html), [{ verseNumber: 105, text: "Your word is a lamp for my feet, a light on my path." }]);
  });
});

describe("YouVersionHelper.getContent rate-limit breaker", () => {
  beforeEach(() => {
    YouVersionHelper.blockedUntil = 0;
    axiosMock.get = mock.fn();
  });

  it("blocks upstream calls for retry-after seconds following a 429", async () => {
    axiosMock.get.mock.mockImplementationOnce(async () => { throw { response: { status: 429, headers: { "retry-after": "300" }, data: "Rate limit exceeded." }, message: "429" }; });
    await assert.rejects(YouVersionHelper.getContent("http://x"), (e) => Boolean(e));
    assert.ok(YouVersionHelper.blockedUntil > Date.now() + 290000);

    await assert.rejects(YouVersionHelper.getContent("http://x"), (e) => objectContains(e, { status: 429 }));
    assert.equal(axiosMock.get.mock.callCount(), 1);
  });

  it("resumes after cooldown expires", async () => {
    YouVersionHelper.blockedUntil = Date.now() - 1;
    axiosMock.get.mock.mockImplementationOnce(async () => ({ data: { ok: true } }));
    assert.deepEqual(await YouVersionHelper.getContent("http://x"), { ok: true });
  });
});

describe("YouVersionHelper.parseChapterHtml", () => {
  it("stores verses under the YOUVERSION- cache key", () => {
    const html = '<span class="yv-v" v="16"></span><span class="yv-vlbl">16</span>For God so loved the world.';
    const verses = YouVersionHelper.parseChapterHtml(html, "JHN", 3, "111");
    assert.equal(verses.length, 1);
    assertObjectContains(verses[0], {
      translationKey: "YOUVERSION-111",
      verseKey: "JHN.3.16",
      bookKey: "JHN",
      chapterNumber: 3,
      verseNumber: 16,
      content: "For God so loved the world.",
      newParagraph: false
    });
  });
});
