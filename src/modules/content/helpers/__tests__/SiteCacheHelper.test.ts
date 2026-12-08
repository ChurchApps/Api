import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import { assertCalledWith } from "../../../../__tests__/assertHelpers.js";

const axiosMock = { post: mock.fn() };
const subMock = { get: mock.fn() };
mock.module("axios", { exports: { default: axiosMock } });
mock.module("../SubDomainHelper.js", { exports: { SubDomainHelper: subMock } });
mock.module("../../../../shared/helpers/Environment.js", { exports: { Environment: { b1AppRoot: "https://{subdomain}.b1.church" } } });

const { SiteCacheHelper } = await import("../SiteCacheHelper.js");

describe("SiteCacheHelper.revalidate", () => {
  beforeEach(() => {
    axiosMock.post = mock.fn(async (): Promise<unknown> => ({ status: 200 }));
    subMock.get = mock.fn();
  });

  it("POSTs B1App /api/revalidate/{sdSlug} for the church subdomain", async () => {
    subMock.get.mock.mockImplementation(async () => "onechurch");
    await SiteCacheHelper.revalidate("church1");
    assertCalledWith(subMock.get, "church1");
    assertCalledWith(axiosMock.post, "https://onechurch.b1.church/api/revalidate/onechurch", null, { timeout: 4000 });
  });

  it("does nothing without a churchId or subdomain", async () => {
    await SiteCacheHelper.revalidate("");
    subMock.get.mock.mockImplementation(async () => "");
    await SiteCacheHelper.revalidate("church1");
    assert.equal(axiosMock.post.mock.callCount(), 0);
  });

  it("swallows B1App errors so content saves still succeed", async () => {
    subMock.get.mock.mockImplementation(async () => "onechurch");
    axiosMock.post.mock.mockImplementation(async () => { throw new Error("timeout"); });
    assert.equal(await SiteCacheHelper.revalidate("church1"), undefined);
  });

  it("encodes the subdomain in the revalidate path", async () => {
    subMock.get.mock.mockImplementation(async () => "one church");
    await SiteCacheHelper.revalidate("church1");
    assertCalledWith(axiosMock.post, "https://one church.b1.church/api/revalidate/one%20church", null, { timeout: 4000 });
  });
});
