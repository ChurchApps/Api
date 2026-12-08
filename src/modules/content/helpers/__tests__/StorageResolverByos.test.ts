import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type { StorageProvider } from "../../models/index.js";
import type { StorageProviderRepo } from "../../repositories/StorageProviderRepo.js";

const Environment = { ministryStuffContentRoot: "https://ms.example.com", contentRoot: "https://content.churchapps.org" };
mock.module("../../../../shared/helpers/Environment.js", { exports: { Environment } });
const providers = new Map<string, unknown>();
mock.module("@churchapps/apihelper", {
  exports: {
    EncryptionHelper: { encrypt: (v: string) => "enc:" + v, decrypt: (v: string) => String(v).replace(/^enc:/, "") },
    StorageProviderFactory: {
      register: (name: string, provider: unknown) => providers.set(name, provider),
      isAvailable: (name: string) => providers.has(name?.toLowerCase()),
      getProvider: (name: string) => providers.get(name?.toLowerCase()),
      getDefault: () => ({ name: "churchapps" })
    }
  }
});

const { StorageResolver } = await import("../StorageResolver.js");
const { DropboxStorageProvider } = await import("../DropboxStorageProvider.js");

// StorageResolver and the BYOS providers only call loadByChurchId / convertAllToModel / save on the repo.
const makeRepo = (rows: StorageProvider[]): Partial<StorageProviderRepo> => ({
  loadByChurchId: mock.fn(async () => rows),
  convertAllToModel: mock.fn((r: StorageProvider[]) => r),
  save: mock.fn(async (m: StorageProvider) => m)
});

describe("StorageResolver BYOS routing", () => {
  it("constructs a per-church provider for an enabled BYOS row", async () => {
    const repo = makeRepo([{ id: "r1", churchId: "ch1", provider: "dropbox", enabled: true, accessToken: "enc:t" }]);
    const storage = await StorageResolver.forChurch(repo as StorageProviderRepo, "ch1");
    assert.equal(storage.name, "dropbox");
    assert.ok(storage.provider instanceof DropboxStorageProvider);
  });

  it("falls back to churchapps when no row is enabled", async () => {
    const repo = makeRepo([{ id: "r1", churchId: "ch1", provider: "dropbox", enabled: false }]);
    const storage = await StorageResolver.forChurch(repo as StorageProviderRepo, "ch1");
    assert.equal(storage.name, "churchapps");
  });

  it("routes files to the provider named on the row, even when disabled", async () => {
    const repo = makeRepo([{ id: "r1", churchId: "ch1", provider: "dropbox", enabled: false, accessToken: "enc:t" }]);
    const storage = await StorageResolver.forFile(repo as StorageProviderRepo, { churchId: "ch1", provider: "dropbox", externalId: "/ch1/files/a.pdf" });
    assert.equal(storage.name, "dropbox");
  });

  it("returns null when the file's provider row was deleted", async () => {
    const repo = makeRepo([]);
    const storage = await StorageResolver.forFile(repo as StorageProviderRepo, { churchId: "ch1", provider: "dropbox", externalId: "x" });
    assert.equal(storage, null);
  });

  it("derives legacy files from their url", async () => {
    const repo = makeRepo([]);
    const storage = await StorageResolver.forFile(repo as StorageProviderRepo, { churchId: "ch1", contentPath: "https://content.churchapps.org/ch1/files/a.pdf?dt=1" });
    assert.equal(storage.name, "churchapps");
    const ms = await StorageResolver.forFile(repo as StorageProviderRepo, { churchId: "ch1", contentPath: "https://ms.example.com/ch1/files/a.pdf" });
    assert.equal(ms.name, "ministrystuff");
  });
});

describe("StorageResolver.keyFromUrl", () => {
  it("strips the content root and query string", () => {
    assert.equal(StorageResolver.keyFromUrl("https://content.churchapps.org/c1/files/arrangement/a1/mix.mp3?dt=9"), "/c1/files/arrangement/a1/mix.mp3");
  });

  it("strips the MinistryStuff root", () => {
    assert.equal(StorageResolver.keyFromUrl("https://ms.example.com/c1/files/arrangement/a1/mix.mp3"), "/c1/files/arrangement/a1/mix.mp3");
  });

  it("collapses a doubled slash from joining a trailing-slash contentRoot with a keyed path", () => {
    assert.equal(StorageResolver.keyFromUrl("https://content.churchapps.org//c1/files/logo.png?dt=1"), "/c1/files/logo.png");
  });

  it("returns empty string for a missing path", () => {
    assert.equal(StorageResolver.keyFromUrl(undefined), "");
  });
});

describe("StorageResolver.publicUrl", () => {
  it("joins churchapps contentRoot and key without a double slash", () => {
    assert.equal(StorageResolver.publicUrl("churchapps", "/c1/files/logo.png"), "https://content.churchapps.org/c1/files/logo.png");
  });

  it("strips a trailing slash on contentRoot before joining", () => {
    const orig = Environment.contentRoot;
    Environment.contentRoot = "https://content.churchapps.org/";
    try {
      assert.equal(StorageResolver.publicUrl("churchapps", "/c1/files/logo.png"), "https://content.churchapps.org/c1/files/logo.png");
    } finally {
      Environment.contentRoot = orig;
    }
  });
});
