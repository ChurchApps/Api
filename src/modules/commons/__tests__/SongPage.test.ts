import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { assertCalledWith, assertObjectContains } from "../../../__tests__/assertHelpers.js";
import { assertLastCalledWith } from "./matchers.js";
import type express from "express";
import type { Reviewer } from "../helpers/ReviewerHelper.js";
import type { AssetFile, SongView } from "../models/index.js";
import type { SongFilters } from "../repositories/SongRepo.js";

mock.module("@churchapps/helpers", { exports: { ...(await import("../__mocks__/churchappsHelpers.js")) } });
mock.module("../controllers/CommonsBaseController.js", {
  exports: {
    CommonsBaseController: class {
      json(obj: unknown, status: number) { return { obj, status }; }
      actionWrapperAnon(_req: unknown, _res: unknown, fn: () => Promise<unknown>) { return fn(); }
    }
  }
});
const ROLES: Record<string, string> = { "score.musicxml": "score", "slides.json": "slides", "timing.json": "timing", "attribution.txt": "attribution", "lyrics.chordpro": "chart" };
mock.module("../helpers/index.js", {
  exports: {
    ChordProHelper: { slug: (t: string) => t },
    ContentLibraryHelper: {
      fileUrls: (asset: { id?: string }, files: AssetFile[]) => Object.fromEntries(files.map((f) => [ROLES[f.name] || f.name, `http://c/${asset.id}/${f.name}`])),
      liveKey: (asset: { id?: string }, name: string) => `commons/assets/song/${asset.id}/${name}`,
      fileKey: (asset: { id?: string }, _files: AssetFile[], name: string) => `commons/assets/song/${asset.id}/${name}`,
      readKey: mock.fn(async (key: string) => (key.endsWith("attribution.txt") ? { buffer: Buffer.from("Amazing Grace\nJohn Newton, 1779\nPublic domain.\n"), contentType: "text/plain" } : null))
    },
    DuplicateHelper: {},
    PublishHelper: { history: mock.fn(async () => [{ submissionId: "sub00000001", note: "Imported", filesChanged: [] as string[], fieldsChanged: [] as string[] }]) },
    recordAssetDownload: mock.fn(async () => 0),
    SubmissionHelper: {},
    // imported by the code under test but unused here (Jest gave undefined)
    isServerAdmin: undefined,
    ReviewerHelper: undefined
  }
});

const { CommonsSongController } = await import("../controllers/CommonsSongController.js");

// MySQL hands tinyint flags back as 0/1, so the fixtures carry numbers where SongView says boolean.
type SongRow = Omit<SongView, "hasChords" | "featured"> & { hasChords?: number; featured?: number };
type Row = Record<string, unknown>;
type SongPageOut = { song: Row & { rightsMatrix: Record<string, unknown> }; history: unknown[]; family: Row[]; similar: Row[] };
const req = (r: Partial<express.Request>) => r as express.Request;
const res = { set: mock.fn() } as unknown as express.Response;

const base = { language: "English", license: "PD", status: "published", writer: "John Newton", year: 1779, themes: "Grace,Salvation", meter: "CM", scripture: "Eph 2:8", songKey: "G", hasChords: 1, confidence: "score", featured: 0, rank: 50, saveCount: 3, downloadCount: 12 };
const SONG: SongRow = { ...base, id: "song0000001", title: "Amazing Grace", parentSongId: null, chordPro: "[G]x", qualityScore: 88, qualityDetail: "{}", proAnswer: "no", submittedBy: "u1", portraitKey: "commons/writers/n.jpg", scoreSource: "abc", publishedKeys: JSON.stringify(["G"]), rights: JSON.stringify({ text: { license: "PD" } }), form: null, listenedKeys: null, contributors: JSON.stringify([{ name: "Ada", what: "correction", submissionId: "sub00000009" }]) };
const LIBRARY: SongRow[] = [
  { ...base, id: "song0000001", title: "Amazing Grace", parentSongId: null },
  { ...base, id: "song0000002", title: "Amazing Grace (Spanish)", parentSongId: "song0000001", language: "Spanish" },
  { ...base, id: "song0000003", title: "Sublime Gracia", parentSongId: "song0000001" },
  { ...base, id: "song0000004", title: "Grace Greater", meter: "CM", scripture: "Eph 2:1", themes: "Grace", rank: 60 },
  { ...base, id: "song0000005", title: "Unrelated", meter: "LM", scripture: "John 3", themes: "Kids" }
];
const FILES: Record<string, AssetFile[]> = {
  song0000001: [{ name: "score.musicxml" }, { name: "slides.json" }, { name: "attribution.txt" }, { name: "lyrics.chordpro" }],
  song0000004: [{ name: "timing.json" }]
};

function songController(au: Reviewer) {
  const repos = {
    assetFile: { loadLiveMany: mock.fn(async (ids: string[]) => Object.fromEntries(ids.map((id) => [id, FILES[id] || []]))), loadLive: mock.fn(async (id: string) => FILES[id] || []) },
    song: {
      loadById: mock.fn(async (id: string) => (id === "song0000001" ? SONG : undefined)),
      loadFamily: mock.fn(async (root: string) => LIBRARY.filter((s) => s.id === root || s.parentSongId === root)),
      loadPublishedSummaries: mock.fn(async (filters: SongFilters) => LIBRARY.filter((s) => !filters?.language || s.language === filters.language))
    }
  };
  const controller = new CommonsSongController();
  Object.assign(controller, {
    repos,
    actionWrapper: (_req: express.Request, _res: express.Response, action: (au: Reviewer) => Promise<unknown>) => action(au),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return { controller, repos };
}
const signedIn = { id: "user0000001", checkAccess: () => false };
const anon = { checkAccess: () => false };

describe("GET /commons/songs/:id/page", () => {
  it("returns song, history, family and explained similar songs — no ratings", async () => {
    const { controller, repos } = songController(signedIn);
    const page = (await controller.page(req({ params: { id: "song0000001" }, query: {} }), res)) as SongPageOut;
    assert.deepEqual(Object.keys(page), ["song", "history", "family", "similar"]);
    assert.ok(!("rating" in page));
    assert.deepEqual(page.history, [{ submissionId: "sub00000001", note: "Imported", filesChanged: [], fieldsChanged: [] }]);
    assert.deepEqual(page.family.map((f) => f.id), ["song0000002", "song0000003"]);
    assertObjectContains(page.family[0], { sundayReady: false, hasScore: false, fileUrls: {} });
    assert.deepEqual(page.similar.map((s) => [s.id, s.reason]), [["song0000004", "Same meter (CM), scripture from Eph and theme Grace."]]);
    assertObjectContains(page.similar[0], { hasTiming: true, fileUrls: { timing: "http://c/song0000004/timing.json" } });
    assertCalledWith(repos.song.loadPublishedSummaries, { language: "English" });
    assert.equal(repos.assetFile.loadLiveMany.mock.callCount(), 2); // family + similar: one files query per list, never per song
  });

  it("carries the full detail: has* from the files, rights matrix, served attribution, contributors, no reviewer fields", async () => {
    const { controller } = songController(signedIn);
    const { song } = (await controller.page(req({ params: { id: "song0000001" }, query: {} }), res)) as SongPageOut;
    assertObjectContains(song, {
      id: "song0000001",
      rank: 50,
      confidence: "score",
      saveCount: 3,
      downloadCount: 12,
      sundayReady: false,
      featured: false,
      hasChords: true,
      hasScore: true,
      hasSlides: true,
      hasTiming: false,
      hasAccompaniment: false,
      ccliReport: false,
      attribution: "Amazing Grace\nJohn Newton, 1779\nPublic domain.",
      publishedKeys: ["G"],
      listenedKeys: [],
      scoreSource: "abc",
      form: null,
      tune: null,
      contributors: [{ name: "Ada", what: "correction", submissionId: "sub00000009" }],
      fileUrls: { score: "http://c/song0000001/score.musicxml", slides: "http://c/song0000001/slides.json", attribution: "http://c/song0000001/attribution.txt", chart: "http://c/song0000001/lyrics.chordpro" }
    });
    assert.deepEqual(song.rights, { text: { license: "PD" }, translation: null, tune: null, arrangement: null, recording: null, artwork: null });
    assert.deepEqual(song.rightsMatrix.project, { allowed: true, conditions: [] });
    for (const k of ["qualityScore", "qualityDetail", "proAnswer", "submittedBy", "portraitKey"]) assert.ok(!(k in song));
  });

  it("404s an unknown song", async () => {
    const { controller } = songController(anon);
    assert.deepEqual(await controller.page(req({ params: { id: "nope" }, query: {} }), res), { obj: {}, status: 404 });
  });
});

describe("GET /commons/songs query params", () => {
  it("forwards sundayReady, confidence, language and q to the repo, trimmed and bounded", async () => {
    const { controller, repos } = songController(anon);
    await controller.getAll(req({ query: { sundayReady: "true", confidence: "chart-only", language: "Spanish", q: "  grace  " } }), res);
    assertCalledWith(repos.song.loadPublishedSummaries, { sundayReady: true, confidence: "chart-only", language: "Spanish", q: "grace" });
    await controller.getAll(req({ query: { q: "x".repeat(300) } }), res);
    assertLastCalledWith(repos.song.loadPublishedSummaries, { sundayReady: false, confidence: undefined, language: undefined, q: "x".repeat(100) });
    await controller.getAll(req({}), res);
    assertLastCalledWith(repos.song.loadPublishedSummaries, { sundayReady: false, confidence: undefined, language: undefined, q: undefined });
    assertLastCalledWith(res.set as unknown as typeof repos.song.loadPublishedSummaries, "Cache-Control", "public, max-age=60");
  });

  it("every list row carries the library fields and not the package files", async () => {
    const { controller } = songController(anon);
    const rows = (await controller.getAll(req({ query: {} }), res)) as Row[];
    const keys = [
      "confidence", "sundayReady", "hymnalCount", "hasChords", "hasScore", "hasSlides", "hasAccompaniment", "rank", "saveCount", "downloadCount"
    ];
    for (const r of rows) for (const k of keys) assert.ok(k in r);
    assert.equal(rows[0].hasScore, true);
    assert.ok(!("fileUrls" in rows[0]));
    assert.ok(!("hasCover" in rows[0]));
    assert.ok(!("writerBio" in rows[0]));
    assert.ok(!("recommendedKey" in rows[0]));
    assert.ok(!("singTimeSeconds" in rows[0]));
    assert.ok(!("rights" in rows[0]));
    assert.ok(!("rightsMatrix" in rows[0]));
  });
});
