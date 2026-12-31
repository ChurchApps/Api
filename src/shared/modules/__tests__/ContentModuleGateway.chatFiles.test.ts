import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";

const provider = {
  getPrivateFileInfo: mock.fn(async () => ({ externalId: "ext1", size: 2048 })),
  readStart: mock.fn(async () => Buffer.from("%PDF-1.7")),
  confirmUpload: mock.fn(async (_id: string) => {}),
  getDownloadUrl: mock.fn(async (id: string) => "https://download/" + id),
  remove: mock.fn(async (_id: string) => {})
};
const resolve = mock.fn(async () => ({ name: "dropbox", provider }));
const TOKEN = "0123456789abcdef0123456789abcdef";
const row = (id: string, personId: string, contentType = "chatMessage") => ({ id, churchId: "c1", contentType, contentId: "conv1", contentPath: `/c1/files/chatMessage/conv1/${personId}/${TOKEN}/a.pdf`, externalId: "ext-" + id, provider: "dropbox" });
const files = [row("f1", "p1"), row("f2", "p2")];
const repos = {
  storageProvider: {},
  file: {
    save: mock.fn(async (f: object) => ({ ...f, id: "new1" })),
    load: mock.fn(async () => files[0]),
    loadForContent: mock.fn(async () => files),
    delete: mock.fn(async (_churchId: string, _id: string) => {})
  }
};
mock.module("../../infrastructure/KyselyPool.js", { exports: { KyselyPool: { getDb: mock.fn() } } });
mock.module("../../infrastructure/RepoManager.js", { exports: { RepoManager: { getRepos: mock.fn(async () => repos) } } });
mock.module("../../../modules/content/helpers/FormFileStorage.js", { exports: { FormFileStorage: { resolve } } });
mock.module("../../../modules/content/helpers/StorageResolver.js", { exports: { StorageResolver: { forFile: async () => ({ name: "dropbox", provider }) } } });

const { getContentModuleGateway } = await import("../ContentModuleGateway.js");
const gateway = getContentModuleGateway();
const deleted = () => repos.file.delete.mock.calls.map((c) => c.arguments[1]);

beforeEach(() => {
  for (const fn of [...Object.values(provider), ...Object.values(repos.file)]) fn.mock.resetCalls();
});

describe("ContentModuleGateway chat files", () => {
  it("shares a verified Google Drive upload by link, and nothing else", async () => {
    await gateway.verifyChatUpload("c1", "/k/a.pdf", "a.pdf");
    assert.equal(provider.confirmUpload.mock.callCount(), 0);
    resolve.mock.mockImplementationOnce(async () => ({ name: "googledrive", provider }));
    assert.deepEqual(await gateway.verifyChatUpload("c1", "/k/a.pdf", "a.pdf"), { provider: "googledrive", externalId: "ext1", size: 2048 });
    assert.deepEqual(provider.confirmUpload.mock.calls.map((c) => c.arguments[0]), ["ext1"]);
  });

  it("does not share a Google Drive file that fails the check, nor a form file", async () => {
    resolve.mock.mockImplementation(async () => ({ name: "googledrive", provider }));
    provider.readStart.mock.mockImplementationOnce(async () => Buffer.from("<html>"));
    assert.deepEqual(await gateway.verifyChatUpload("c1", "/k/a.pdf", "a.pdf"), { error: "invalid_file" });
    await gateway.verifyFormUpload("c1", "/k/a.pdf", "a.pdf");
    assert.equal(provider.confirmUpload.mock.callCount(), 0);
  });

  it("records the file on the conversation", async () => {
    const saved = await gateway.saveChatFile("c1", "conv1", "/k/a.pdf", "a.pdf", { provider: "dropbox", externalId: "ext1", size: 2048 });
    assert.deepEqual(saved, { id: "new1", churchId: "c1", contentType: "chatMessage", contentId: "conv1", fileName: "a.pdf", contentPath: "/k/a.pdf", fileType: "application/pdf", size: 2048, provider: "dropbox", externalId: "ext1" });
  });

  it("loads and opens only chat files", async () => {
    const file = await gateway.loadChatFile("c1", "f1");
    assert.equal(await gateway.getChatFileUrl(file), "https://download/ext-f1");
    repos.file.load.mock.mockImplementationOnce(async () => row("f3", "p1", "formSubmission"));
    assert.equal(await gateway.loadChatFile("c1", "f3"), null);
  });

  it("deletes the named files only when that person uploaded them", async () => {
    await gateway.deleteChatFiles("c1", "conv1", ["f1", "f2"], "p1");
    assert.deepEqual(deleted(), ["f1"]);
    assert.deepEqual(provider.remove.mock.calls.map((c) => c.arguments[0]), ["ext-f1"]);
  });

  it("deletes every file of the conversation, even when the provider fails", async () => {
    provider.remove.mock.mockImplementationOnce(async () => { throw new Error("down"); });
    await gateway.deleteChatFiles("c1", "conv1");
    assert.deepEqual(deleted(), ["f1", "f2"]);
  });
});
