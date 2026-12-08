import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";

type AnyMock = ReturnType<typeof mock.fn>;
// jest's mockReset() in beforeEach: get is replaced with a fresh mock there.
const axios: { get: AnyMock } = { get: mock.fn() };
mock.module("axios", { exports: { default: axios } });
mock.module("../../../../shared/infrastructure/index.js", { exports: { RepoManager: { getRepos: mock.fn() } } });
mock.module("../../../../shared/webhooks/UrlValidator.js", { exports: { UrlValidator: { validate: mock.fn(async () => null), isPrivateIp: mock.fn(() => false) } } });

const { DomainHealthHelper } = await import("../DomainHealthHelper.js");
const { SafeHttp } = await import("../../../../shared/webhooks/SafeHttp.js");

describe("DomainHealthHelper.verifyDomain", () => {
  beforeEach(() => {
    axios.get = mock.fn(async () => ({ headers: { "content-type": "application/json" }, data: { error: "no challenge" } }));
  });

  it("checks the church's domain without following redirects", async () => {
    await DomainHealthHelper.verifyDomain("www.example.org");

    const config = axios.get.mock.calls[0].arguments[1];
    assert.equal(config.maxRedirects, 0);
  });

  it("checks the address actually connected to, not just the pre-flight lookup", async () => {
    await DomainHealthHelper.verifyDomain("www.example.org");

    const config = axios.get.mock.calls[0].arguments[1];
    assert.equal(config.lookup, SafeHttp.guardedLookup);
  });

  it("still reports a domain served by our proxy as valid", async () => {
    assert.equal(await DomainHealthHelper.verifyDomain("www.example.org"), true);
  });
});
