import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { assertCalledWith, assertObjectContains } from "../../../__tests__/assertHelpers.js";
import { any, assertCalledWithArgs, objectContaining } from "./matchers.js";
import type express from "express";
import type { AssetFile, Song, SongView } from "../models/index.js";

mock.module("@churchapps/helpers", { exports: { ...(await import("../__mocks__/churchappsHelpers.js")) } });
mock.module("../helpers/CommonsMauticHelper.js", { exports: { CommonsMauticHelper: { tagUser: mock.fn(async () => {}), afterSave: mock.fn(async () => {}), afterSubmit: mock.fn(async () => {}), syncWriter: mock.fn(async () => {}) } } });
mock.module("../controllers/CommonsBaseController.js", { exports: { CommonsBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
mock.module("../../../shared/helpers/index.js", {
  exports: {
    Permissions: { server: { admin: { contentType: "Server", action: "Admin" } } },
    Environment: { worshipCommonsRoot: "http://localhost:3104" }
  }
});
// jest.requireActual: the real ReviewerHelper, loaded after the mocks above.
const { ReviewerHelper } = await import("../helpers/ReviewerHelper.js");
const ROLES: Record<string, string> = { "score.musicxml": "score", "slides.json": "slides", "timing.json": "timing", "tune.abc": "abc" };
mock.module("../helpers/index.js", {
  exports: {
  // imported by the code under test but unused here (Jest gave undefined)
    isServerAdmin: undefined,
    ReviewerHelper,
    CommonsMailHelper: {},
    DuplicateHelper: {},
    ContentLibraryHelper: {
      fileUrls: (asset: { id?: string }, files: AssetFile[]) => Object.fromEntries(files.map((f) => [ROLES[f.name] || f.name, `http://c/${asset.id}/${f.name}`])),
      liveKey: (asset: { id?: string }, name: string) => `commons/assets/song/${asset.id}/${name}`,
      fileKey: (asset: { id?: string }, _files: AssetFile[], name: string) => `commons/assets/song/${asset.id}/${name}`,
      readKey: mock.fn(async (): Promise<null> => null)
    },
    PublishHelper: {},
    QualityHelper: {},
    userNames: mock.fn(async () => ({}))
  }
});

const { CommonsAdminController } = await import("../controllers/CommonsAdminController.js");

// MySQL hands the hasChords tinyint back as 0/1, so the fixture carries a number where SongView says boolean.
type SongRow = Omit<SongView, "hasChords"> & { hasChords?: number };
type ListenReq = Parameters<CommonsAdminController["listen"]>[0];
type Row = Record<string, unknown>;

const FULL: AssetFile[] = [{ name: "score.musicxml" }, { name: "slides.json" }, { name: "lyrics.chordpro" }];

function listenController(overrides: Partial<SongRow> = {}, files: AssetFile[] = FULL, admin = true) {
  const song: SongRow = {
    id: "song0000001",
    title: "Amazing Grace",
    status: "published",
    license: "PD",
    language: "English",
    writer: "John Newton",
    songKey: "G",
    hasChords: 1,
    confidence: "score",
    scoreSource: "abc",
    publishedKeys: JSON.stringify(["G", "F"]),
    listenedKeys: null,
    sundayReadyBy: null,
    sundayReadyAt: null,
    rights: null,
    form: null,
    ...overrides
  };
  const repos = {
    song: {
      loadById: mock.fn(async () => song),
      update: mock.fn(async (_id: string, fields: Partial<Song>) => Object.assign(song, fields))
    },
    assetFile: { loadLive: mock.fn(async () => files) }
  };
  const au = { id: "admin000001", checkAccess: () => admin };
  const controller = new CommonsAdminController();
  Object.assign(controller, {
    repos,
    actionWrapper: (_req: express.Request, _res: express.Response, action: (u: typeof au) => Promise<unknown>) => action(au),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  const listen = (keys: unknown) => {
    const req: Partial<ListenReq> = { params: { id: "song0000001" }, body: { keys }, headers: {} };
    return controller.listen(req as ListenReq, {} as express.Response);
  };
  return { listen, repos, song };
}

describe("POST /commons/admin/songs/:id/listen", () => {
  it("promotes to sunday-ready when the heard keys cover every published key of a package with score, chords and slides", async () => {
    const { listen, repos } = listenController();
    const detail = (await listen(["F", "G", "G "])) as Row;
    assertCalledWithArgs(repos.song.update, "song0000001", objectContaining({ listenedKeys: JSON.stringify(["F", "G"]), sundayReadyBy: "admin000001", sundayReadyAt: any(Date), confidence: "sunday-ready" }));
    assertObjectContains(detail, { id: "song0000001", confidence: "sunday-ready", sundayReady: true, listenedKeys: ["F", "G"], sundayReadyBy: "admin000001", hasScore: true, hasSlides: true, hasChords: true });
    assert.equal(typeof detail.sundayReadyAt, "string");
    assert.ok("rightsMatrix" in detail);
  });

  it("records a partial listen without promoting", async () => {
    const { listen, repos } = listenController();
    const detail = (await listen(["G"])) as Row;
    assertCalledWithArgs(repos.song.update, "song0000001", objectContaining({ listenedKeys: JSON.stringify(["G"]), confidence: "score" }));
    assertObjectContains(detail, { sundayReady: false, listenedKeys: ["G"], sundayReadyBy: "admin000001" });
  });

  it("never promotes a package missing its score, slides or chords", async () => {
    const noSlides = listenController({}, [{ name: "score.musicxml" }]);
    assert.equal(((await noSlides.listen(["G", "F"])) as Row).confidence, "score");
    const noScore = listenController({ scoreSource: null }, [{ name: "slides.json" }]);
    assert.equal(((await noScore.listen(["G", "F"])) as Row).confidence, "chart-only");
    const noChords = listenController({ hasChords: 0 });
    assert.equal(((await noChords.listen(["G", "F"])) as Row).confidence, "score");
  });

  it("treats Open Hymnal ABC as a score when MusicXML was never registered", async () => {
    const abc = listenController({ scoreSource: "abc" }, [{ name: "tune.abc" }, { name: "slides.json" }, { name: "lyrics.chordpro" }]);
    assert.equal(((await abc.listen(["G", "F"])) as Row).confidence, "sunday-ready");
  });

  it("clears back to the computed tier on an empty list", async () => {
    const { listen, repos } = listenController({ confidence: "sunday-ready", listenedKeys: JSON.stringify(["G", "F"]), sundayReadyBy: "admin000001", sundayReadyAt: new Date() });
    const detail = (await listen([])) as Row;
    assertCalledWith(repos.song.update, "song0000001", { listenedKeys: null, sundayReadyBy: null, sundayReadyAt: null, confidence: "score" });
    assertObjectContains(detail, { confidence: "score", sundayReady: false, listenedKeys: [], sundayReadyBy: null, sundayReadyAt: null });
  });

  it("falls back to the song key when nothing was published yet", async () => {
    const { listen } = listenController({ publishedKeys: null, songKey: "D" });
    assert.equal(((await listen(["D"])) as Row).confidence, "sunday-ready");
  });

  it("rejects bad bodies, non-reviewers and unknown songs", async () => {
    const { listen } = listenController();
    assert.equal(((await listen("G")) as Row).status, 400);
    assert.equal(((await listen(["H"])) as Row).status, 400);
    assert.equal(((await listen(["G", "G#", "Bbm", "not a key"])) as Row).status, 400);
    const visitor = listenController({}, FULL, false);
    assert.deepEqual(await visitor.listen(["G"]), { obj: {}, status: 401 });
    const gone = listenController();
    gone.repos.song.loadById.mock.mockImplementation(async () => undefined);
    assert.deepEqual(await gone.listen(["G"]), { obj: {}, status: 404 });
  });
});
