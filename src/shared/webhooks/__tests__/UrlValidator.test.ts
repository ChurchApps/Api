import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { UrlValidator } from "../UrlValidator.js";
import { SafeHttp } from "../SafeHttp.js";

describe("UrlValidator.isPrivateIp", () => {
  for (const ip of [
    "127.0.0.1",
    "10.1.2.3",
    "169.254.169.254",
    "192.168.0.1",
    "172.20.0.1",
    "100.64.0.1",
    "::1",
    "::",
    "fe80::1",
    "fd00::1",
    "ff02::1",
    "::ffff:169.254.169.254",
    "::ffff:a9fe:a9fe",
    "::ffff:7f00:1",
    "::a9fe:a9fe",
    "0:0:0:0:0:ffff:a9fe:a9fe",
    "64:ff9b::a9fe:a9fe",
    "2002:a9fe:a9fe::1"
  ]) {
    it(`blocks ${ip}`, () => {
      assert.equal(UrlValidator.isPrivateIp(ip), true);
    });
  }

  for (const ip of ["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111", "::ffff:8.8.8.8", "2002:0808:0808::1"]) {
    it(`allows ${ip}`, () => {
      assert.equal(UrlValidator.isPrivateIp(ip), false);
    });
  }

  it("blocks the normalized bracketed mapped hostname", () => {
    assert.equal(UrlValidator.isBlockedHostname(new URL("https://[::ffff:169.254.169.254]/").hostname), true);
  });
});

describe("SafeHttp", () => {
  it("connect-time lookup rejects hosts that resolve to a private address", async () => {
    const err = await new Promise<Error | null>((resolve) => SafeHttp.guardedLookup("localhost", { all: true }, (e) => resolve(e)));
    assert.match(err?.message, /private address/);
    const err2 = await new Promise<Error | null>((resolve) => SafeHttp.guardedLookup("localhost", {}, (e) => resolve(e)));
    assert.match(err2?.message, /private address/);
  });

  it("refuses private IP literals and non-https", async () => {
    await assert.rejects(SafeHttp.post("https://[::ffff:a9fe:a9fe]/", {}, "{}", 2000, 100), /not allowed/);
    await assert.rejects(SafeHttp.post("http://example.com/", {}, "{}", 2000, 100), /https/);
  });
});
