import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type express from "express";
import type { SongView } from "../models/index.js";

mock.module("@churchapps/helpers", { exports: { ...(await import("../__mocks__/churchappsHelpers.js")) } });
mock.module("../controllers/CommonsBaseController.js", { exports: { CommonsBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
// jest.requireActual: the real DuplicateHelper, loaded after the mocks above.
const { DuplicateHelper } = await import("../helpers/DuplicateHelper.js");
mock.module("../helpers/index.js", {
  exports: {
  // imported by the code under test but unused here (Jest gave undefined)
    isServerAdmin: undefined,
    ReviewerHelper: undefined,
    PublishHelper: undefined,
    ChordProHelper: { slug: (t: string) => t },
    ContentLibraryHelper: { fileUrls: () => ({}) },
    DuplicateHelper,
    recordAssetDownload: mock.fn(async () => 0),
    SubmissionHelper: {}
  }
});

const { CommonsSongController } = await import("../controllers/CommonsSongController.js");

const LIBRARY = [
  { id: "song0000001", title: "Amazing Grace", writer: "John Newton", chordPro: "{title: Amazing Grace}\n{key: G}\n\nVerse 1\n[G]Amazing grace! how [C]sweet the [G]sound,\nthat saved a wretch like [D]me!" },
  { id: "song0000002", title: "The Old Rugged Cross", writer: "George Bennard", chordPro: "Verse 1\n[Bb]On a hill far away stood an old rugged cross" },
  { id: "song0000003", title: "Every Valley", writer: "Playwright Composer", chordPro: "Chorus\n[D]Every valley shall be lifted" }
];

function songController() {
  const repos = { song: { loadPublishedForDuplicates: mock.fn(async (): Promise<SongView[]> => LIBRARY) } };
  const controller = new CommonsSongController();
  Object.assign(controller, {
    repos,
    actionWrapperAnon: (_req: express.Request, _res: express.Response, action: () => Promise<unknown>) => action()
  });
  return { controller, repos };
}

const req = (query: Record<string, string>) => ({ query, params: {}, headers: {} } as express.Request);
const res = {} as express.Response;

describe("DuplicateHelper", () => {
  it("folds case, punctuation and a leading article out of a title", () => {
    assert.equal(DuplicateHelper.foldName("The Old Rugged Cross"), "oldruggedcross");
    assert.equal(DuplicateHelper.similarName("Amazing Grace!", "amazing grace"), true);
    assert.equal(DuplicateHelper.similarName("Amazing Grace", "Amazing Grace (Live)"), true);
    assert.equal(DuplicateHelper.similarName("Amazing Grace", "Every Valley"), false);
    assert.equal(DuplicateHelper.similarName("", "Amazing Grace"), false);
  });

  it("reads the first sung line past directives, stanza labels and chords", () => {
    assert.equal(DuplicateHelper.firstLine(LIBRARY[0].chordPro), "Amazing grace! how sweet the sound,");
    assert.equal(DuplicateHelper.firstLine("Chorus\n[D]Every valley shall be lifted"), "Every valley shall be lifted");
    assert.equal(DuplicateHelper.firstLine(""), "");
  });

  it("ranks a title-and-writer match above a title-only one", () => {
    const hits = DuplicateHelper.matches({ title: "Amazing Grace", writer: "John Newton" }, [...LIBRARY, { id: "song0000004", title: "Amazing Grace", writer: "Someone Else", chordPro: "" }]);
    assert.deepEqual(hits[0], { id: "song0000001", title: "Amazing Grace", writer: "John Newton" });
    assert.equal(hits.length, 2);
  });
});

describe("GET /commons/songs/similar", () => {
  it("finds the published song behind a retitled submission by its first line", async () => {
    const { controller } = songController();
    const hits = await controller.similar(req({ title: "Grace Astounding", firstLine: "Amazing grace! how sweet the sound," }), res);
    assert.deepEqual(hits, [{ id: "song0000001", title: "Amazing Grace", writer: "John Newton" }]);
  });

  it("finds it by title alone and reports nothing for an original song", async () => {
    const { controller } = songController();
    assert.deepEqual(await controller.similar(req({ title: "the old rugged cross" }), res), [{ id: "song0000002", title: "The Old Rugged Cross", writer: "George Bennard" }]);
    assert.deepEqual(await controller.similar(req({ title: "A Song Nobody Has Written Yet" }), res), []);
  });

  it("does not read the library when there is nothing to match on", async () => {
    const { controller, repos } = songController();
    assert.deepEqual(await controller.similar(req({ writer: "John Newton" }), res), []);
    assert.equal(repos.song.loadPublishedForDuplicates.mock.callCount(), 0);
  });
});
