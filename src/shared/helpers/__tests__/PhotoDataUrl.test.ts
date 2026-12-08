import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PhotoDataUrl } from "../PhotoDataUrl.js";

const dataUrl = (type: string, bytes: Buffer) => "data:image/" + type + ";base64," + bytes.toString("base64");
const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
const JPEG = Buffer.from("ffd8ffe000104a464946", "hex");
const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.from("24000000", "hex"), Buffer.from("WEBPVP8 ")]);

describe("PhotoDataUrl.isAcceptable", () => {
  it("accepts real png, jpeg and webp bytes", () => {
    assert.equal(PhotoDataUrl.isAcceptable(dataUrl("png", PNG), true), true);
    assert.equal(PhotoDataUrl.isAcceptable(dataUrl("png", PNG)), true);
    assert.equal(PhotoDataUrl.isAcceptable(dataUrl("jpeg", JPEG)), true);
    assert.equal(PhotoDataUrl.isAcceptable(dataUrl("JPG", JPEG)), true);
    assert.equal(PhotoDataUrl.isAcceptable(dataUrl("webp", WEBP)), true);
  });

  it("refuses bytes that are not the image type the data url names", () => {
    assert.equal(PhotoDataUrl.isAcceptable(dataUrl("png", Buffer.from("<html><script>x</script></html>")), true), false);
    assert.equal(PhotoDataUrl.isAcceptable(dataUrl("png", Buffer.from("PK\u0003\u0004 zip archive bytes"))), false);
    assert.equal(PhotoDataUrl.isAcceptable(dataUrl("jpeg", PNG)), false);
    assert.equal(PhotoDataUrl.isAcceptable(dataUrl("webp", JPEG)), false);
    assert.equal(PhotoDataUrl.isAcceptable("data:image/png;base64,", true), false);
  });

  it("keeps the type and size limits", () => {
    assert.equal(PhotoDataUrl.isAcceptable(dataUrl("jpeg", JPEG), true), false);
    assert.equal(PhotoDataUrl.isAcceptable("data:text/html;base64,PHNjcmlwdD4="), false);
    assert.equal(PhotoDataUrl.isAcceptable(undefined), false);
    const huge = Buffer.concat([PNG, Buffer.alloc(6 * 1024 * 1024)]);
    assert.equal(PhotoDataUrl.isAcceptable(dataUrl("png", huge), true), false);
  });
});
