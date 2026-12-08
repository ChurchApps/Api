import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";

const Environment: { b1AppRoot?: string } = {};
mock.module("../Environment.js", { exports: { Environment } });
const { AppUrlHelper } = await import("../AppUrlHelper.js");

describe("AppUrlHelper.b1AppUrl", () => {
  afterEach(() => { delete Environment.b1AppRoot; });

  it("fills the church subdomain into the hosted template", () => {
    Environment.b1AppRoot = "https://{subdomain}.b1.church";
    assert.equal(AppUrlHelper.b1AppUrl("grace"), "https://grace.b1.church");
  });

  it("falls back to the hosted domain when B1APP_ROOT is unset", () => {
    assert.equal(AppUrlHelper.b1AppUrl("grace"), "https://grace.b1.church");
  });

  it("uses a bare origin as-is on a self-hosted install, without a trailing slash", () => {
    Environment.b1AppRoot = "https://mychurch.example.org/";
    assert.equal(AppUrlHelper.b1AppUrl("church"), "https://mychurch.example.org");
  });
});
