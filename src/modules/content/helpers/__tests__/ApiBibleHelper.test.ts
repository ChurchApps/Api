import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import { objectContains } from "../../../../__tests__/assertHelpers.js";
import type { BibleHttpError } from "../BibleApiTypes.js";

const axiosMock = { get: mock.fn() };
mock.module("@churchapps/apihelper", { exports: { ArrayHelper: { getOne: mock.fn(() => null) } } });
mock.module("../../../../shared/helpers/Environment.js", { exports: { Environment: { apiBibleKey: "test" } } });
mock.module("axios", { exports: { default: axiosMock, get: axiosMock.get } });

const { ApiBibleHelper } = await import("../ApiBibleHelper.js");

describe("ApiBibleHelper.getVerseText", () => {
  beforeEach(() => { axiosMock.get = mock.fn(); });

  it("returns [] when the upstream payload has no content array", async () => {
    axiosMock.get.mock.mockImplementationOnce(async () => ({ data: { data: {} } }));
    assert.deepEqual(await ApiBibleHelper.getVerseText("KJV", "GEN.1.1", "GEN.1.2"), []);
  });

  it("attaches HTTP status on axios failures", async () => {
    const err: BibleHttpError = new Error("Request failed with status code 400");
    err.response = { status: 400 };
    axiosMock.get.mock.mockImplementationOnce(async () => { throw err; });
    await assert.rejects(ApiBibleHelper.getVerseText("KJV", "GEN.1.1", "GEN.1.2"), (e) => objectContains(e, { status: 400 }));
  });
});

describe("ApiBibleHelper.getContent", () => {
  beforeEach(() => { axiosMock.get = mock.fn(); });

  it("returns the response body unchanged", async () => {
    axiosMock.get.mock.mockImplementationOnce(async () => ({ data: { data: [{ id: "x" }] } }));
    assert.deepEqual(await ApiBibleHelper.getContent("https://example.test/bibles"), { data: [{ id: "x" }] });
  });

  // api.bible sometimes hangs and answers 504 after ~29 s, which ran the Lambda into its 29 s limit.
  it("gives up on api.bible before the Lambda time limit", async () => {
    axiosMock.get.mock.mockImplementationOnce(async () => ({ data: {} }));
    await ApiBibleHelper.getContent("https://example.test/bibles");
    const timeout = (axiosMock.get.mock.calls[0].arguments[1] as { timeout?: number })?.timeout;
    assert.ok(timeout > 0);
    assert.ok(timeout <= 15000);
  });

  it("reports a timed-out request as 504", async () => {
    const err: BibleHttpError = new Error("timeout of 15000ms exceeded");
    err.code = "ECONNABORTED";
    axiosMock.get.mock.mockImplementationOnce(async () => { throw err; });
    await assert.rejects(ApiBibleHelper.getContent("https://example.test/bibles"), (e) => objectContains(e, { status: 504 }));
  });
});
