import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { assertCalledWith, assertObjectContains } from "../../../__tests__/assertHelpers.js";
import { anything, assertCalledWithArgs, objectContaining } from "./matchers.js";
import type { PublishContext } from "../helpers/publishHooks/index.js";
import type { SongView } from "../models/index.js";
import type { Repos } from "../repositories/Repos.js";
import type { AuthorRepo } from "../repositories/AuthorRepo.js";
import type { SongRepo } from "../repositories/SongRepo.js";

mock.module("@churchapps/helpers", { exports: { ...(await import("../__mocks__/churchappsHelpers.js")) } });
mock.module("../helpers/ContentLibraryHelper.js", { exports: { ContentLibraryHelper: { songJson: mock.fn((view: SongView) => ({ id: view.id, status: view.status })), renderChordpro: () => "{title: x}\n" } } });

const { licenseUrlFor, packageFields, songPublishHook } = await import("../helpers/publishHooks/song.js");
const { ContentLibraryHelper } = await import("../helpers/ContentLibraryHelper.js");

const CHART = "Verse 1\n[G]Amazing grace! how [C]sweet the sound\n\nChorus\nPraise God";
const LYRICS = "Verse 1\nAmazing grace! how sweet the sound";
const parse = (v: unknown) => (typeof v === "string" ? JSON.parse(v) : v);

type SongMocks = Pick<SongRepo, "loadSatellite" | "upsert" | "loadById">;
type AuthorMocks = Pick<AuthorRepo, "loadIdByName" | "findOrCreate" | "loadById" | "update">;
// the hook only touches song and author; the rest of Repos is never read
const mockRepos = (song: SongMocks, author: AuthorMocks) => ({ song, author }) as Repos;
// these hook runs never read a live file, so the fixtures leave readFile out
const hookCtx = (ctx: Omit<PublishContext, "readFile">) => ctx as PublishContext;

describe("packageFields", () => {
  it("derives the chart-only tier, first line, rights, form and keys for a first publish", () => {
    const f = packageFields({ chordPro: CHART, songKey: "G" }, undefined, "WC", "Ada Writer", ["demoAudio.mp3", "lyrics.chordpro"], ["demoAudio.mp3"]);
    assertObjectContains(f, { confidence: "chart-only", firstLine: "Amazing grace! how sweet the sound", hasChords: true, scoreSource: null });
    assert.deepEqual(parse(f.rights), {
      text: { license: "WC", holder: "Ada Writer" },
      translation: null,
      tune: { license: "WC", holder: "Ada Writer" },
      arrangement: { license: "WC", holder: "Ada Writer" },
      recording: { license: "WC", holder: "Ada Writer" },
      artwork: null
    });
    assert.deepEqual(parse(f.form), { status: "draft", sections: [{ label: "Verse 1", lyric: 1 }, { label: "Chorus", lyric: 2 }], defaultOrder: ["Verse 1", "Chorus"] });
    assert.deepEqual(parse(f.publishedKeys), ["G"]);
    assert.ok(!("listenedKeys" in f));
  });

  it("is lyrics-only without chords, and artwork appears only with an art file", () => {
    const f = packageFields({ chordPro: LYRICS }, undefined, "PD", "", ["art.png"], []);
    assertObjectContains(f, { confidence: "lyrics-only", hasChords: false });
    assertObjectContains(parse(f.rights), { artwork: { license: "PD" }, recording: null });
    assert.deepEqual(parse(f.rights).text, { license: "PD" });
    assert.deepEqual(parse(f.publishedKeys), []);
  });

  it("an uploaded score is a master; a seeded abc conversion keeps its source and the same score tier", () => {
    const uploaded = packageFields({ chordPro: CHART }, undefined, "WC", "W", ["score.musicxml", "tune.abc"], ["score.musicxml"]);
    assertObjectContains(uploaded, { confidence: "score", scoreSource: "master" });
    const seeded = packageFields({ chordPro: CHART }, { chordPro: CHART, scoreSource: "abc", confidence: "score" }, "PD", "W", ["score.musicxml", "tune.abc"], []);
    assertObjectContains(seeded, { confidence: "score", scoreSource: "abc" });
  });

  it("reads file names by basename, whatever package folder they sit in", () => {
    const f = packageFields({ chordPro: CHART, songKey: "G" }, undefined, "WC", "Ada", ["derivatives/score.musicxml", "sources/demoAudio.mp3", "masters/art.png", "masters/lyrics.chordpro"], ["sources/score.musicxml"]);
    assertObjectContains(f, { confidence: "score", scoreSource: "master" });
    assertObjectContains(parse(f.rights), { recording: { license: "WC", holder: "Ada" }, artwork: { license: "WC", holder: "Ada" } });
    const gate = packageFields({ chordPro: CHART }, { chordPro: CHART, confidence: "sunday-ready", scoreSource: "abc" }, "PD", "W", ["derivatives/score.musicxml", "sources/tune.abc"], ["sources/tune.abc"]);
    assertObjectContains(gate, { confidence: "score", listenedKeys: null });
  });

  it("a MusicXML score is the writer's own however it was named: zipped, .xml, or sent as sheet music", () => {
    for (const name of ["sources/score.mxl", "sources/score.xml", "sources/sheetPdf.musicxml"]) {
      assertObjectContains(packageFields({ chordPro: CHART }, undefined, "WC", "W", [name], [name]), { confidence: "score", scoreSource: "master" });
    }
    // replacing a sketch the pipeline made from the recording
    const sketch = { chordPro: CHART, scoreSource: "midi" as const, confidence: "generated-from-midi" as const };
    assertObjectContains(packageFields({ chordPro: CHART }, sketch, "WC", "W", ["output/composition/score.musicxml", "sources/score.mxl"], ["sources/score.mxl"]), { scoreSource: "master", confidence: "score" });
    // a PDF is not a score, and a rebuilt sketch is still a sketch
    assertObjectContains(packageFields({ chordPro: CHART }, undefined, "WC", "W", ["sources/sheetPdf.pdf"], ["sources/sheetPdf.pdf"]), { scoreSource: null, confidence: "chart-only" });
    assertObjectContains(packageFields({ chordPro: CHART }, sketch, "WC", "W", ["output/composition/score.musicxml"], []), { scoreSource: "midi" });
  });

  it("keeps sunday-ready, the listen record, an approved form and a key pin when neither lyrics nor score files changed", () => {
    const existing = { chordPro: CHART, confidence: "sunday-ready", scoreSource: "abc", listenedKeys: '["G","F"]', publishedKeys: '["G","F"]', form: '{"status":"approved","sections":[{"label":"Verse 1","lyric":1}],"defaultOrder":["Verse 1"]}', rights: '{"text":{"license":"PD","basis":"published 1779","holder":"John Newton"},"tune":null}' };
    const f = packageFields({ chordPro: CHART, songKey: "G", bpm: 90 }, existing, "PD", "John Newton", ["score.musicxml", "demoAudio.mp3"], ["demoAudio.mp3"]);
    assert.equal(f.confidence, "sunday-ready");
    assert.ok(!("listenedKeys" in f));
    assert.equal(parse(f.form).status, "approved");
    assert.deepEqual(parse(f.publishedKeys), ["G", "F"]);
    assert.deepEqual(parse(f.rights).text, { license: "PD", basis: "published 1779", holder: "John Newton" });
  });

  it("drops sunday-ready and clears the listen record when the lyrics change or a score file changes", () => {
    const existing = { chordPro: CHART, confidence: "sunday-ready", scoreSource: "abc", form: '{"status":"approved","sections":[],"defaultOrder":[]}' };
    const lyrics = packageFields({ chordPro: CHART + "\nmore" }, existing, "PD", "W", ["score.musicxml"], []);
    assertObjectContains(lyrics, { confidence: "score", listenedKeys: null, sundayReadyBy: null, sundayReadyAt: null });
    assert.equal(parse(lyrics.form).status, "draft");
    const score = packageFields({}, existing, "PD", "W", ["score.musicxml", "tune.abc"], ["tune.abc"]);
    assertObjectContains(score, { confidence: "score", listenedKeys: null });
    assert.equal(parse(score.form).status, "approved");
  });

  it("a layer whose license changed is rewritten from the asset license", () => {
    const f = packageFields({ chordPro: CHART }, { chordPro: CHART, rights: '{"text":{"license":"PD","basis":"old"}}' }, "CC-BY", "W", [], []);
    assert.deepEqual(parse(f.rights).text, { license: "CC-BY", holder: "W" });
  });
});

describe("songPublishHook.onPublish", () => {
  it("upserts the package columns and writes song.json from the asset status, never a literal", async () => {
    const repos = mockRepos(
      { loadSatellite: mock.fn(async (): Promise<undefined> => undefined), upsert: mock.fn(async () => {}), loadById: mock.fn(async () => ({ id: "asset000001", status: "unpublished", title: "T" })) },
      { loadIdByName: mock.fn(async (): Promise<undefined> => undefined), findOrCreate: mock.fn(async () => "author00001"), loadById: mock.fn(async () => ({ id: "author00001" })), update: mock.fn(async () => {}) }
    );
    const written: Record<string, string> = {};
    await songPublishHook.onPublish(hookCtx({
      asset: { id: "asset000001", assetType: "song", license: "WC", status: "unpublished" },
      submission: { id: "sub00000001", submittedBy: "user0000001", payload: {} },
      detail: { writer: "Ada", chordPro: CHART, songKey: "G" },
      files: [{ name: "sources/demoAudio.mp3" }],
      filesChanged: [{ name: "sources/demoAudio.mp3", action: "add" }],
      version: 1,
      repos,
      writeFile: async (name, _ct, body) => { written[name] = body.toString(); }
    }));
    assertCalledWithArgs(repos.song.upsert, objectContaining({ assetId: "asset000001", confidence: "chart-only", firstLine: "Amazing grace! how sweet the sound", hasChords: true, publishedKeys: '["G"]' }));
    assert.deepEqual(parse(repos.song.upsert.mock.calls[0].arguments[0].rights).recording, { license: "WC", holder: "Ada" });
    assertCalledWithArgs(ContentLibraryHelper.songJson, objectContaining({ status: "unpublished" }), anything());
    assert.deepEqual(Object.keys(written).sort(), ["lyrics.chordpro", "song.json"]);
    assert.deepEqual(JSON.parse(written["song.json"]), { id: "asset000001", status: "unpublished" });
  });

  it("copies an optional CCLI number from the payload onto the song row", async () => {
    const repos = mockRepos(
      { loadSatellite: mock.fn(async (): Promise<undefined> => undefined), upsert: mock.fn(async () => {}), loadById: mock.fn(async () => ({ id: "asset000001", status: "unpublished", title: "T" })) },
      { loadIdByName: mock.fn(async (): Promise<undefined> => undefined), findOrCreate: mock.fn(async () => "author00001"), loadById: mock.fn(async () => ({ id: "author00001" })), update: mock.fn(async () => {}) }
    );
    await songPublishHook.onPublish(hookCtx({
      asset: { id: "asset000001", assetType: "song", license: "WC", status: "unpublished" },
      submission: { id: "sub00000001", submittedBy: "user0000001", payload: {} },
      detail: { writer: "Ada", chordPro: CHART, songKey: "G", ccli: "22025" },
      files: [],
      filesChanged: [],
      version: 1,
      repos,
      writeFile: async () => {}
    }));
    assertCalledWithArgs(repos.song.upsert, objectContaining({ ccli: "22025" }));
  });

  it("keeps a credit naming several writers for display; a single writer shows the author's name", async () => {
    const publish = async (writer: string) => {
      const repos = mockRepos(
        { loadSatellite: mock.fn(async (): Promise<undefined> => undefined), upsert: mock.fn(async () => {}), loadById: mock.fn(async () => ({ id: "asset000001", title: "T" })) },
        { loadIdByName: mock.fn(async (): Promise<undefined> => undefined), findOrCreate: mock.fn(async (n: string) => "id-" + n), loadById: mock.fn(async (): Promise<undefined> => undefined), update: mock.fn(async () => {}) }
      );
      await songPublishHook.onPublish(hookCtx({ asset: { id: "asset000001", assetType: "song", license: "WC" }, submission: { id: "sub00000001", payload: {} }, detail: { writer, chordPro: CHART }, files: [], filesChanged: [], version: 1, repos, writeFile: async () => {} }));
      return repos.song.upsert.mock.calls[0].arguments[0];
    };
    assertObjectContains(await publish("Words by Joy Marquéz • Music by Doug Gregan"), { authorId: "id-Joy Marquéz", writerCredit: "Words by Joy Marquéz • Music by Doug Gregan" });
    assertObjectContains(await publish("Isaac Watts"), { authorId: "id-Isaac Watts", writerCredit: null });
  });

  describe("author claim", () => {
    const run = async (opts: { submittedBy: string; existingAuthor?: string }) => {
      const repos = mockRepos(
        { loadSatellite: mock.fn(async (): Promise<undefined> => undefined), upsert: mock.fn(async () => {}), loadById: mock.fn(async () => ({ id: "asset000001", status: "published", title: "T" })) },
        { loadIdByName: mock.fn(async () => opts.existingAuthor), findOrCreate: mock.fn(async () => "author00001"), loadById: mock.fn(async () => ({ id: "author00001" })), update: mock.fn(async () => {}) }
      );
      await songPublishHook.onPublish(hookCtx({
        asset: { id: "asset000001", assetType: "song", license: "WC", status: "published", publisherUserId: "publisher01" },
        submission: { id: "sub00000001", submittedBy: opts.submittedBy, payload: {} },
        detail: { writer: "Ada", chordPro: CHART },
        files: [],
        filesChanged: [],
        version: 1,
        repos,
        writeFile: async () => {}
      }));
      return repos.author.update;
    };

    it("claims a newly created single-writer row for the publisher", async () => {
      assertCalledWith(await run({ submittedBy: "publisher01" }), "author00001", { userId: "publisher01" });
    });

    it("never claims for a third-party submitter", async () => {
      assert.equal((await run({ submittedBy: "someoneelse" })).mock.callCount(), 0);
    });

    it("never claims a writer already in the library", async () => {
      assert.equal((await run({ submittedBy: "publisher01", existingAuthor: "author00001" })).mock.callCount(), 0);
    });
  });
});

describe("licenseUrlFor", () => {
  it("names the license URL for every attribution-required license, so validate does not block the publish", () => {
    assert.equal(licenseUrlFor("larry-holder"), "https://larryholdermusic.org/copyright.html");
    assert.equal(licenseUrlFor("CC-BY"), "https://creativecommons.org/licenses/by/4.0/");
    assert.equal(licenseUrlFor("CC-BY-NC-SA"), "https://creativecommons.org/licenses/by-nc-sa/4.0/");
  });

  it("needs no URL for WC or PD, and keeps an existing URL for anything else", () => {
    assert.equal(licenseUrlFor("WC"), undefined);
    assert.equal(licenseUrlFor("PD"), undefined);
    assert.equal(licenseUrlFor("WC", "https://example.com/l"), "https://example.com/l");
  });

  it("drops doctrine scores when the words change and singability when the melody does, never for a chord fix", async () => {
    const run = async (chordPro: string, changed: string[]) => {
      const songScore = { deleteDoctrine: mock.fn(async () => {}), deleteSingability: mock.fn(async () => {}) };
      const repos = Object.assign(mockRepos(
        { loadSatellite: mock.fn(async () => ({ assetId: "asset000001", chordPro: CHART })), upsert: mock.fn(async () => {}), loadById: mock.fn(async () => ({ id: "asset000001", title: "T" })) },
        { loadIdByName: mock.fn(async () => "author00001"), findOrCreate: mock.fn(async () => "author00001"), loadById: mock.fn(async () => ({ id: "author00001" })), update: mock.fn(async () => {}) }
      ), { songScore }) as unknown as Repos;
      await songPublishHook.onPublish(hookCtx({ asset: { id: "asset000001", assetType: "song", license: "WC" }, submission: { id: "sub00000001", payload: {} }, detail: { writer: "Ada", chordPro }, files: [], filesChanged: changed.map((name) => ({ name, action: "add" })), version: 2, repos, writeFile: async () => {} }));
      return [songScore.deleteDoctrine.mock.callCount(), songScore.deleteSingability.mock.callCount()];
    };
    assert.deepEqual(await run(CHART.replace("[G]", "[D]"), []), [0, 0]);
    assert.deepEqual(await run(CHART.replace("sweet", "loud"), []), [1, 0]);
    assert.deepEqual(await run(CHART, ["sources/tune.abc"]), [0, 1]);
  });
});
