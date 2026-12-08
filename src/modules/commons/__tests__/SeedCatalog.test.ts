import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { assertMatches, containsEqual, objectContaining, stringContaining } from "./matchers.js";
import { assertObjectContains } from "../../../__tests__/assertHelpers.js";
import * as fs from "fs";
import * as path from "path";
import type { Asset, AssetFile, Author, Song, Submission } from "../models/index.js";

let n = 0;
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: { shortId: () => `seedid${String(++n).padStart(5, "0")}` } } });

const { authorLinksJson, buildCatalog, chordproBody, writerFolderSlugs } = await import("../../../../tools/commons-seed/catalog");

/** buildCatalog stores the submission payload as its JSON column string */
type SeedSubmission = Omit<Submission, "payload"> & { payload: string };
type SeedCatalog = { assets: Asset[]; songs: Song[]; authors: Author[]; assetFiles: AssetFile[]; submissions: SeedSubmission[] };
type CatalogRow = Record<string, string>;

const REPO = path.join(import.meta.dirname, "fixtures", "package-repo");
const OWN = "songs/en/public-domain/a-child-of-light-fixsong0001";
const WORK = "works/abide-fixture";

describe("buildCatalog seeds the database from the package, with the catalog row as the fallback", () => {
  const { assets, songs, authors, assetFiles, submissions } = buildCatalog(REPO) as SeedCatalog;
  const own = songs.find((s) => s.assetId === "fixsong0001");
  const inherited = songs.find((s) => s.assetId === "fixsong0002");
  const namesFor = (id: string) => assetFiles.filter((f) => f.assetId === id).map((f) => f.name).sort();

  it("builds the song row from masters/song.json and masters/lyrics.chordpro, not the catalog row", () => {
    // song.json says bpm 96 and three themes; the catalog row says 120 and two
    assert.equal(own.bpm, 96);
    assert.equal(assets.find((a) => a.id === "fixsong0001").tags, "Assurance,Kids,Heritage");
    // the ChordPro body comes from lyrics.chordpro with the directive header stripped
    assert.equal(own.chordPro, "Verse 1\n[Eb]My Father is rich in houses and lands, He [Bb7]holdeth\nthe wealth [Eb]of the world\n\nChorus\nI'm a child of the King\nA child of the King");
    assert.equal(own.firstLine, "My Father is rich in houses and lands, He holdeth");
    assert.equal(own.hasChords, true);
    // the Imported submission carries the same record
    assertObjectContains(JSON.parse(submissions.find((s) => s.assetId === "fixsong0001").payload).detail, { bpm: 96, writer: "Harriet Buell" });
    assert.deepEqual(authors.map((a) => a.name).sort(), ["Harriet Buell", "Joshua Stegmann"]);
  });

  it("merges the harvested sources: hymnal count from sources/hymnary.json and the video from sources/video.json", () => {
    assert.equal(own.hymnalCount, 512);
    assert.equal(own.videoUrl, "https://www.youtube.com/watch?v=fixtureVid01");
    assert.equal(inherited.hymnalCount, 0); // no hymnary.json: catalog value
    assert.equal(inherited.videoUrl, null);
  });

  it("falls back to the catalog row for what the package lacks: confidence, parentSongId, a missing song.json field", () => {
    assertObjectContains(own, { confidence: "score", tune: null, year: 1877, scripture: "Rom 8:14-17" });
    assertObjectContains(inherited, { confidence: "lyrics-only", parentSongId: "fixsong0001", relationLabel: "German original", firstLine: "Ach bleib mit deiner Gnade", hasChords: false });
  });

  it("reads rights, form and a missing meter from masters/song.json, and sing time from duration.json", () => {
    // toMatchObject is recursive: the nested objects are subsets too
    assertMatches(JSON.parse(own.rights), objectContaining({ text: objectContaining({ license: "PD", basis: "published 1877" }), artwork: objectContaining({ basis: "worshipcommons" }), recording: null }));
    assert.deepEqual(JSON.parse(own.form), { status: "draft", sections: [{ label: "Verse 1", lyric: 1 }, { label: "Chorus", lyric: 2 }], defaultOrder: ["Verse 1", "Chorus"] });
    assert.equal(own.singTimeSeconds, 152);
    assert.equal(own.meter, null);
    assert.equal(inherited.meter, "7.6.7.6");
    assert.equal(inherited.singTimeSeconds, null);
    assert.equal(JSON.parse(inherited.form).status, "approved");
  });

  it("publishes the song key and marks a served ABC score in masters/ as the notes master", () => {
    assert.deepEqual(JSON.parse(own.publishedKeys), ["Eb"]);
    assert.equal(own.scoreSource, "master");
    assert.equal(inherited.scoreSource, "master");
  });

  it("registers one live assetFiles row per served file under its catalog key — the repo path is the bucket key, nothing is copied", () => {
    assert.deepEqual(namesFor("fixsong0001"), [
      `${OWN}/derivatives/attribution.txt`,
      `${OWN}/derivatives/chart.chordpro`,
      `${OWN}/derivatives/duration.json`,
      `${OWN}/derivatives/slides.json`,
      `${OWN}/derivatives/timing.json`,
      `${OWN}/masters/cover.webp`,
      `${OWN}/masters/score.musicxml`,
      `${OWN}/masters/song.json`,
      `${OWN}/sources/extra/AllOfMyHeart2021_acc.mp3`,
      `${OWN}/sources/tune.abc`,
      `${OWN}/sources/tune.mid`
    ]);
    assert.ok(!containsEqual(namesFor("fixsong0001"), stringContaining("chart.pdf")));
    assert.ok(!containsEqual(namesFor("fixsong0001"), stringContaining("cover-thumb")));
    // lyrics.chordpro is served but not registered: the publish hook owns that row
    assert.ok(!containsEqual(namesFor("fixsong0001"), stringContaining("lyrics.chordpro")));
    assert.equal(assetFiles.every((f) => !f.name.includes("\\")), true);
    assert.ok(assetFiles.find((f) => f.assetId === "fixsong0001" && f.name === `${OWN}/derivatives/duration.json`).sizeBytes > 0);
    assert.equal(new Set(assetFiles.map((f) => f.id)).size, assetFiles.length);
    assert.ok(!("copies" in buildCatalog(REPO)));
  });

  it("finds a works-only row's package by id and points inherited files at the work's own keys; song.json anchors the song's package", () => {
    assert.deepEqual(namesFor("fixsong0002"), [
      "songs/de/public-domain/bleib-bei-uns-fixsong0002/masters/song.json",
      `${WORK}/derivatives/cover-thumb.webp`,
      `${WORK}/masters/score.musicxml`,
      `${WORK}/sources/tune.abc`,
      `${WORK}/sources/tune.mid`
    ]);
  });

  it("maps the catalog row's url columns to files by catalog key and carries its confidence onto the songs row", () => {
    const row: CatalogRow = JSON.parse(fs.readFileSync(path.join(REPO, "catalog.json"), "utf8")).rows.find((r: CatalogRow) => r.id === "fixsong0001");
    for (const col of ["midiUrl", "abcUrl", "artUrl", "lyricsUrl"]) assert.ok(namesFor("fixsong0001").includes(row[col]));
    assert.equal(own.confidence, row.confidence);
    assert.equal(inherited.confidence, "lyrics-only");
    assert.ok((["score", "generated-from-midi", "chart-only", "lyrics-only"]).includes(own.confidence));
  });

  it("keeps the writer portrait as a key under the commons prefix, and none when no row names one", () => {
    assert.equal(authors.every((a) => a.portraitUrl === null), true);
  });

  it("copies supportLinks from writers/<slug>/writer.json onto the matching author row", () => {
    const harriet = authors.find((a) => a.name === "Harriet Buell");
    assert.deepEqual(JSON.parse(harriet.links), [{ label: "Site", url: "https://harriet.example", support: true }]);
    assert.equal(authors.find((a) => a.name === "Joshua Stegmann").links, null);
  });

  it("merges supportLinks from each named person in a composite credit", () => {
    assert.deepEqual(JSON.parse(authorLinksJson("Elton Smith", REPO) || "[]"), [{ label: "Songs of Praise", url: "https://songsofpraise.org/", support: true }]);
    assert.deepEqual(JSON.parse(authorLinksJson("Harriet Buell / Elton Smith", REPO) || "[]"), [
      { label: "Site", url: "https://harriet.example", support: true },
      { label: "Songs of Praise", url: "https://songsofpraise.org/", support: true }
    ]);
  });
});

describe("package path helpers", () => {

  it("writerFolderSlugs matches the full credit and each named person", () => {
    assert.deepEqual(writerFolderSlugs("Larry Holder"), ["larry-holder"]);
    assert.deepEqual(writerFolderSlugs("Larry Holder / Elton Smith · tr. André Esterhuyse"), [
      "larry-holder-elton-smith-tr-andré-esterhuyse",
      "larry-holder",
      "elton-smith",
      "andré-esterhuyse"
    ]);
  });

  it("chordproBody strips the directive header and the one blank line after it, keeping the body verbatim", () => {
    assert.equal(chordproBody("{title: T}\n{key: G}\n\nVerse 1\n[G]Sing\n"), "Verse 1\n[G]Sing");
    assert.equal(chordproBody("Verse 1\nNo header\n"), "Verse 1\nNo header");
    assert.equal(chordproBody("{title: T}\r\n\r\nVerse 1\r\nCRLF\r\n"), "Verse 1\nCRLF");
  });
});
