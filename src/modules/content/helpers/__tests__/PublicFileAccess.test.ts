import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isFormFile, isPublicFile, isPublicDiskFilePath } from "../PublicFileAccess.js";

describe("isPublicFile", () => {
  it("treats website files as public", () => {
    assert.equal(isPublicFile({ contentType: "website" }), true);
  });

  it("treats arrangement audio as public", () => {
    assert.equal(isPublicFile({ contentType: "arrangement" }), true);
  });

  it("treats uploaded sermon audio as public", () => {
    assert.equal(isPublicFile({ contentType: "sermon" }), true);
  });

  it("treats group and other files as private", () => {
    assert.equal(isPublicFile({ contentType: "group" }), false);
    assert.equal(isPublicFile({ contentType: "groupLeader" }), false);
    assert.equal(isPublicFile({}), false);
    assert.equal(isPublicFile(null), false);
  });
});

describe("isFormFile", () => {
  it("keeps form answer and chat files away from the generic file routes", () => {
    for (const contentType of ["formSubmission", "chatMessage", "ChatMessage ", "chatmessagé"]) assert.equal(isFormFile({ contentType }), true, contentType);
    assert.equal(isFormFile({ contentType: "group" }), false);
  });
});

describe("isPublicDiskFilePath", () => {
  it("allows website disk paths", () => {
    assert.equal(isPublicDiskFilePath("/c1/files/logo.png"), true);
    assert.equal(isPublicDiskFilePath("/c1/files/website/cid/logo.png"), true);
    assert.equal(isPublicDiskFilePath("/content/c1/files/logo.png"), true);
  });

  it("allows arrangement disk paths", () => {
    assert.equal(isPublicDiskFilePath("/c1/files/arrangement/a1/track.mp3"), true);
    assert.equal(isPublicDiskFilePath("/content/c1/files/arrangement/a1/track.mp3"), true);
  });

  it("allows sermon audio disk paths", () => {
    assert.equal(isPublicDiskFilePath("/c1/files/sermon/s1/message.mp3"), true);
    assert.equal(isPublicDiskFilePath("/content/c1/files/sermon/s1/message.mp3?dt=123"), true);
  });

  it("rejects private disk paths", () => {
    assert.equal(isPublicDiskFilePath("/c1/files/group/g1/secret.pdf"), false);
    assert.equal(isPublicDiskFilePath("/c1/files/groupLeader/g1/notes.pdf"), false);
    assert.equal(isPublicDiskFilePath("/c1/files/group/g1/../website/x.png"), false);
    assert.equal(isPublicDiskFilePath("/files/download/abc"), false);
    assert.equal(isPublicDiskFilePath("/c1/files/group/g1/../arrangement/a1/track.mp3"), false);
    assert.equal(isPublicDiskFilePath("/c1/files/sermon/s1/../../group/g1/secret.pdf"), false);
  });

  it("allows the image folders the Api writes to disk", () => {
    assert.equal(isPublicDiskFilePath("/c1/membership/people/p1.png"), true);
    assert.equal(isPublicDiskFilePath("/content/c1/membership/people/p1.png"), true);
    assert.equal(isPublicDiskFilePath("/c1/membership/people/pending/p1-123.png"), true);
    assert.equal(isPublicDiskFilePath("/c1/settings/logoLight.png"), true);
    assert.equal(isPublicDiskFilePath("/c1/settings/users/u1/photo.png"), true);
    assert.equal(isPublicDiskFilePath("/c1/streamingLive/sermons/s1.png"), true);
    assert.equal(isPublicDiskFilePath("/c1/streamingLive/playlists/pl1.png"), true);
    assert.equal(isPublicDiskFilePath("/c1/gallery/photos/a.jpg"), true);
    assert.equal(isPublicDiskFilePath("/stockPhotos/nature/a.jpg"), true);
  });

  it("keeps the sso photo stash and traversal out of the image folders private", () => {
    assert.equal(isPublicDiskFilePath("/sso-photos/u1.txt"), false);
    assert.equal(isPublicDiskFilePath("/c1/membership/../files/group/g1/x.pdf"), false);
    assert.equal(isPublicDiskFilePath("/stockPhotos"), false);
    assert.equal(isPublicDiskFilePath("/c1/settings"), false);
  });
});
