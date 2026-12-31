import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ChatFileRules } from "../ChatFileRules.js";

const TOKEN = "0123456789abcdef0123456789abcdef";

describe("ChatFileRules", () => {
  it("builds a key that names its uploader", () => {
    const key = ChatFileRules.buildKey("c1", "conv1", "p1", TOKEN, "../flyer.pdf");
    assert.equal(key, `/c1/files/chatMessage/conv1/p1/${TOKEN}/flyer.pdf`);
    assert.equal(ChatFileRules.uploaderOf(key), "p1");
    assert.equal(ChatFileRules.uploaderOf("/c1/files/group/g1/a.pdf"), null);
  });

  it("refuses unsafe ids, tokens and names", () => {
    assert.equal(ChatFileRules.buildKey("c1", "../x", "p1", TOKEN, "a.pdf"), null);
    assert.equal(ChatFileRules.buildKey("c1", "conv1", "", TOKEN, "a.pdf"), null);
    assert.equal(ChatFileRules.buildKey("c1", "conv1", "p1", "short", "a.pdf"), null);
    assert.equal(ChatFileRules.buildKey("c1", "conv1", "p1", TOKEN, ""), null);
  });

  it("finds the attachments a message names, on any host", () => {
    assert.deepEqual(ChatFileRules.attachmentIds("Hi\n\n[a.pdf](https://grace.b1.church/mobile/attachment/f-1_x) http://localhost/mobile/attachment/f2"), ["f-1_x", "f2"]);
    assert.deepEqual(ChatFileRules.attachmentIds("no files"), []);
    assert.deepEqual(ChatFileRules.attachmentIds(null), []);
  });

  it("previews an attachment as its file name", () => {
    assert.equal(ChatFileRules.previewText("Look\n\n[a b.pdf](https://grace.b1.church/mobile/attachment/f1)"), "Look\n\na b.pdf");
    assert.equal(ChatFileRules.previewText("[site](https://example.com)"), "[site](https://example.com)");
  });
});
