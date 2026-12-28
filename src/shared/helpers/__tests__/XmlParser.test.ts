import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { XmlParser } from "../XmlParser.js";

// The parser's objects have no prototype; compare them as plain data.
const parse = (xml: string) => JSON.parse(JSON.stringify(XmlParser.parse(xml)));

describe("XmlParser", () => {
  it("reads text, attributes, repeated elements and CDATA", () => {
    const xml = "<?xml version=\"1.0\"?><!-- <note> --><r><a> 1 &amp; 2 </a><i id=\"x>y\" n='it&#39;s'/><i>two</i><h><![CDATA[<p>&amp;</p>]]></h></r>";
    assert.deepEqual(parse(xml), { r: { a: "1 & 2", i: [{ "@_id": "x>y", "@_n": "it's" }, "two"], h: "<p>&amp;</p>" } });
  });

  it("closes elements that were left open", () => {
    assert.deepEqual(parse("<r><d>one<br>two</d><e>3</e></x>"), { r: { d: { br: "two", "#text": "one" }, e: "3" } });
  });

  it("does not expand entities a document declares", () => {
    assert.deepEqual(parse("<!DOCTYPE r [<!ENTITY big \"boom\"><!ENTITY f SYSTEM \"file:///etc/passwd\">]><r>&big;&f;</r>"), { r: "&big;&f;" });
  });

  it("does not let an element name reach the object prototype", () => {
    XmlParser.parse("<r><__proto__><polluted>1</polluted></__proto__></r>");
    assert.equal(({} as Record<string, unknown>).polluted, undefined);
  });

  it("rejects cut-off or very deep input", () => {
    for (const xml of ["<r><a", "<r><![CDATA[x", "<!-- x", "<a>".repeat(200)]) assert.throws(() => XmlParser.parse(xml), undefined, xml.slice(0, 20));
  });
});
