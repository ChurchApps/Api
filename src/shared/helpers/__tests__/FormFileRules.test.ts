import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { FormFileRules, FORM_FILE_MAX_BYTES } from "../FormFileRules.js";

const TOKEN = "0123456789abcdef0123456789abcdef";

describe("FormFileRules.checkType", () => {
  for (const [name, mime] of [["licence.pdf", "application/pdf"], ["card.JPG", "image/jpeg"], ["card.jpeg", "image/jpeg"], ["scan.png", "image/png"]]) {
    it(`accepts ${name} as ${mime}`, () => assert.equal(FormFileRules.checkType(name, mime, 1000), null));
  }
  it("refuses other types", () => assert.equal(FormFileRules.checkType("notes.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", 1000), "unsupported_file_type"));
  it("refuses an extension that disagrees with the mime type", () => assert.equal(FormFileRules.checkType("page.html.pdf", "text/html", 1000), "unsupported_file_type"));
  it("refuses files over 10 MB", () => assert.equal(FormFileRules.checkType("big.pdf", "application/pdf", FORM_FILE_MAX_BYTES + 1), "file_too_large"));
  it("refuses an empty file", () => assert.equal(FormFileRules.checkType("empty.pdf", "application/pdf", 0), "file_too_large"));
});

describe("FormFileRules.checkMagic", () => {
  it("matches a PDF header", () => assert.equal(FormFileRules.checkMagic(Buffer.from("%PDF-1.7"), "a.pdf"), true));
  it("matches a JPEG header", () => assert.equal(FormFileRules.checkMagic(Buffer.from([0xff, 0xd8, 0xff, 0xe0]), "a.jpg"), true));
  it("matches a PNG header", () => assert.equal(FormFileRules.checkMagic(Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a
  ]), "a.png"), true));
  it("refuses HTML named .pdf", () => assert.equal(FormFileRules.checkMagic(Buffer.from("<html>"), "a.pdf"), false));
  it("refuses a PNG named .jpg", () => assert.equal(FormFileRules.checkMagic(Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a
  ]), "a.jpg"), false));
});

describe("FormFileRules.buildKey", () => {
  it("builds the per-question key and reads the question back", () => {
    const key = FormFileRules.buildKey("CHU00000001", "FRM00000001", "QUE00000001", TOKEN, "../../Blue Card.pdf");
    assert.equal(key, "/CHU00000001/files/formSubmission/FRM00000001/QUE00000001/" + TOKEN + "/Blue Card.pdf");
    assert.equal(FormFileRules.questionIdOf(key), "QUE00000001");
  });
  it("refuses ids with path characters and tokens it did not make", () => {
    assert.equal(FormFileRules.buildKey("CHU00000001", "../x", "QUE00000001", TOKEN, "a.pdf"), null);
    assert.equal(FormFileRules.buildKey("CHU00000001", "FRM00000001", "QUE00000001", "short", "a.pdf"), null);
  });
  it("shortens long names but keeps the extension, so the key fits files.externalId", () => {
    const key = FormFileRules.buildKey("CHU00000001", "FRM00000001", "QUE00000001", TOKEN, "x".repeat(300) + ".pdf");
    assert.ok(key.length <= 255);
    assert.ok(key.endsWith(".pdf"));
  });
});
