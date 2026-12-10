import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type { StorageProviderRepo } from "../../repositories/StorageProviderRepo.js";

const forChurch = mock.fn(async (): Promise<{ name: string; provider: unknown }> => ({ name: "churchapps", provider: {} }));
mock.module("../StorageResolver.js", { exports: { StorageResolver: { forChurch } } });
const { FormFileStorage } = await import("../FormFileStorage.js");

const repo = {} as StorageProviderRepo;

describe("FormFileStorage.resolve", () => {
  // Nothing is ever written to the default store, and S3-compatible storage needs a public-read bucket.
  for (const name of ["churchapps", "ministrystuff", "s3"]) {
    it(`has no storage for form files on ${name}`, async () => {
      forChurch.mock.mockImplementationOnce(async () => ({ name, provider: {} }));
      assert.equal(await FormFileStorage.resolve(repo, "c1"), null);
    });
  }
  for (const name of ["googledrive", "dropbox", "onedrive"]) {
    it(`uses the church's ${name}`, async () => {
      const provider = { name };
      forChurch.mock.mockImplementationOnce(async () => ({ name, provider }));
      assert.deepEqual(await FormFileStorage.resolve(repo, "c1"), { name, provider });
    });
  }
});
