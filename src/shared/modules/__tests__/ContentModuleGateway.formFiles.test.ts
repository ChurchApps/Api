import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";

const provider = {
  getPrivateUploadUrl: mock.fn(async () => ({ url: "https://upload", fields: {}, key: "k" })),
  getPrivateFileInfo: mock.fn(async (): Promise<{ externalId: string; size: number } | null> => ({ externalId: "ext1", size: 2048 })),
  readStart: mock.fn(async () => Buffer.from("%PDF-1.7")),
  getPrivateOpenUrl: mock.fn(async (id: string) => "https://open/" + id),
  remove: mock.fn(async () => {})
};
const resolve = mock.fn(async (): Promise<{ name: string; provider: typeof provider } | null> => ({ name: "dropbox", provider }));
const forFile = mock.fn(async () => ({ name: "dropbox", provider }));
const files = [
  { id: "file1", churchId: "c1", contentPath: "/c1/files/formSubmission/f1/q1/0123456789abcdef0123456789abcdef/licence.pdf", externalId: "ext1", provider: "dropbox" },
  { id: "file2", churchId: "c1", contentPath: "/c1/files/formSubmission/f1/q2/0123456789abcdef0123456789abcdef/card.png", externalId: "ext2", provider: "dropbox" }
];
const repos = {
  storageProvider: {},
  file: { save: mock.fn(async (f: unknown) => f), loadForContent: mock.fn(async () => files), delete: mock.fn(async () => {}) }
};
mock.module("../../infrastructure/KyselyPool.js", { exports: { KyselyPool: { getDb: mock.fn() } } });
mock.module("../../infrastructure/RepoManager.js", { exports: { RepoManager: { getRepos: mock.fn(async () => repos) } } });
mock.module("../../../modules/content/helpers/FormFileStorage.js", { exports: { FormFileStorage: { resolve } } });
mock.module("../../../modules/content/helpers/StorageResolver.js", { exports: { StorageResolver: { forFile } } });

const { getContentModuleGateway } = await import("../ContentModuleGateway.js");
const gateway = getContentModuleGateway();

beforeEach(() => {
  for (const fn of [...Object.values(provider), resolve, forFile, repos.file.save, repos.file.delete]) fn.mock.resetCalls();
});

describe("ContentModuleGateway form files", () => {
  it("has no upload link when the church has no eligible storage", async () => {
    resolve.mock.mockImplementationOnce(async () => null);
    assert.equal(await gateway.getFormUploadUrl("c1", "/k/a.pdf", "application/pdf", 10), null);
  });

  it("passes the browser's origin to the storage provider", async () => {
    await gateway.getFormUploadUrl("c1", "/k/a.pdf", "application/pdf", 10, "https://grace.b1.church");
    assert.deepEqual(provider.getPrivateUploadUrl.mock.calls[0].arguments as unknown[], ["/k/a.pdf", "application/pdf", 10, { origin: "https://grace.b1.church" }]);
  });

  it("refuses to verify when nothing was uploaded under the key", async () => {
    provider.getPrivateFileInfo.mock.mockImplementationOnce(async () => null);
    assert.deepEqual(await gateway.verifyFormUpload("c1", "/k/a.pdf", "a.pdf"), { error: "file_not_found" });
  });

  it("removes an upload whose bytes are not what the name claims", async () => {
    provider.readStart.mock.mockImplementationOnce(async () => Buffer.from("<html>"));
    assert.deepEqual(await gateway.verifyFormUpload("c1", "/k/a.pdf", "a.pdf"), { error: "invalid_file" });
    assert.equal(provider.remove.mock.calls[0].arguments[0], "ext1");
  });

  it("removes an upload over 10 MB", async () => {
    provider.getPrivateFileInfo.mock.mockImplementationOnce(async () => ({ externalId: "ext1", size: 10485761 }));
    assert.deepEqual(await gateway.verifyFormUpload("c1", "/k/a.pdf", "a.pdf"), { error: "invalid_file" });
    assert.equal(provider.remove.mock.callCount(), 1);
  });

  it("verifies a good upload", async () => {
    assert.deepEqual(await gateway.verifyFormUpload("c1", "/k/a.pdf", "a.pdf"), { provider: "dropbox", externalId: "ext1", size: 2048 });
    assert.equal(provider.remove.mock.callCount(), 0);
  });

  it("records the file on the submission", async () => {
    await gateway.saveFormFile("c1", "sub1", "/c1/files/formSubmission/f1/q1/t/a.pdf", "a.pdf", { provider: "dropbox", externalId: "ext1", size: 2048 });
    assert.deepEqual(repos.file.save.mock.calls[0].arguments[0], { churchId: "c1", contentType: "formSubmission", contentId: "sub1", fileName: "a.pdf", contentPath: "/c1/files/formSubmission/f1/q1/t/a.pdf", fileType: "application/pdf", size: 2048, provider: "dropbox", externalId: "ext1" });
  });

  it("opens the file for the asked question", async () => {
    assert.equal(await gateway.getFormFileUrl("c1", "sub1", "q2"), "https://open/ext2");
    assert.equal(await gateway.getFormFileUrl("c1", "sub1", "q9"), null);
  });

  it("deletes only the asked question's file, or all of them", async () => {
    await gateway.deleteFormFiles("c1", "sub1", "q1");
    assert.deepEqual(repos.file.delete.mock.calls.map((c) => c.arguments[1]), ["file1"]);
    await gateway.deleteFormFiles("c1", "sub1");
    assert.deepEqual(repos.file.delete.mock.calls.map((c) => c.arguments[1]), ["file1", "file1", "file2"]);
    assert.equal(provider.remove.mock.callCount(), 3);
  });
});
