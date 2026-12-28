import { decodeEntities } from "./HtmlEntities.js";

export type XmlNode = string | XmlRecord;
export interface XmlRecord { [name: string]: XmlNode | XmlNode[] }

interface OpenElement { name: string; attributes: XmlRecord; children: XmlRecord; hasChildren: boolean; text: string }

const MAX_DEPTH = 100;
const MAX_TAG_LENGTH = 100_000;

// Reads feed-style XML into plain objects. A text-only element becomes its trimmed text; any other becomes an object with
// "@_name" attributes, "#text", and child elements (an array when a name repeats). Input is untrusted: a DOCTYPE is skipped,
// so entities can't be declared, and depth and tag length are capped.
export class XmlParser {
  static parse(xml: string): XmlRecord {
    const open = (name: string, attributes: XmlRecord): OpenElement => ({ name, attributes, children: Object.create(null), hasChildren: false, text: "" });
    const root = open("", Object.create(null));
    const stack = [root];
    const close = () => {
      const element = stack.pop();
      const parent = stack[stack.length - 1];
      XmlParser.add(parent.children, element.name, XmlParser.toNode(element));
      parent.hasChildren = true;
    };

    let at = 0;
    while (at < xml.length) {
      const current = stack[stack.length - 1];
      const tag = xml.indexOf("<", at);
      if (tag !== at) current.text += decodeEntities(xml.slice(at, tag === -1 ? xml.length : tag));
      if (tag === -1) break;

      if (xml.startsWith("<!--", tag)) {
        at = XmlParser.after(xml, "-->", tag + 4);
      } else if (xml.startsWith("<![CDATA[", tag)) {
        at = XmlParser.after(xml, "]]>", tag + 9);
        current.text += xml.slice(tag + 9, at - 3);
      } else if (xml.startsWith("<?", tag)) {
        at = XmlParser.after(xml, "?>", tag + 2);
      } else if (xml.startsWith("<!", tag)) {
        const end = XmlParser.after(xml, ">", tag);
        at = xml.slice(tag, end).includes("[") ? XmlParser.after(xml, ">", XmlParser.after(xml, "]", tag)) : end;
      } else if (xml.startsWith("</", tag)) {
        at = XmlParser.after(xml, ">", tag);
        const name = xml.slice(tag + 2, at - 1).trim();
        // A close tag also closes whatever was left open inside it. One that matches nothing is ignored.
        const depth = stack.map((e) => e.name).lastIndexOf(name);
        if (depth > 0) while (stack.length > depth) close();
      } else {
        at = XmlParser.tagEnd(xml, tag);
        const selfClosing = xml[at - 2] === "/";
        const body = xml.slice(tag + 1, at - (selfClosing ? 2 : 1));
        const name = /^[^\s]+/.exec(body)?.[0];
        if (!name) throw new Error("Invalid XML tag");
        if (stack.length > MAX_DEPTH) throw new Error("XML is nested too deeply");
        stack.push(open(name, XmlParser.attributes(body.slice(name.length))));
        if (selfClosing) close();
      }
    }
    while (stack.length > 1) close();
    return root.children;
  }

  private static after(xml: string, token: string, from: number): number {
    const index = xml.indexOf(token, from);
    if (index === -1) throw new Error("XML ended early");
    return index + token.length;
  }

  // A ">" inside a quoted attribute value does not end the tag.
  private static tagEnd(xml: string, tag: number): number {
    let quote = "";
    const limit = Math.min(xml.length, tag + MAX_TAG_LENGTH);
    for (let i = tag + 1; i < limit; i++) {
      const c = xml[i];
      if (quote) {
        if (c === quote) quote = "";
      } else if (c === "\"" || c === "'") quote = c;
      else if (c === ">") return i + 1;
    }
    throw new Error("XML tag is not closed");
  }

  private static attributes(text: string): XmlRecord {
    const result: XmlRecord = Object.create(null);
    for (const [, name, double, single] of text.matchAll(/([^\s=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'))?/g)) {
      const value = double ?? single;
      if (value !== undefined) result["@_" + name] = decodeEntities(value.trim());
    }
    return result;
  }

  private static toNode({ attributes, children, hasChildren, text }: OpenElement): XmlNode {
    const trimmed = text.trim();
    if (!hasChildren && Object.keys(attributes).length === 0) return trimmed;
    const node: XmlRecord = Object.assign(Object.create(null), children, attributes);
    if (trimmed) node["#text"] = trimmed;
    return node;
  }

  private static add(target: XmlRecord, name: string, node: XmlNode): void {
    const existing = target[name];
    if (existing === undefined) target[name] = node;
    else if (Array.isArray(existing)) existing.push(node);
    else target[name] = [existing, node];
  }
}
