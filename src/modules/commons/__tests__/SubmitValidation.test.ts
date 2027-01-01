import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { arrayContaining, assertMatches } from "./matchers.js";
import type { SubmissionPayload } from "../models/index.js";

mock.module("@churchapps/helpers", { exports: { ...(await import("../__mocks__/churchappsHelpers.js")) } });

const { ASSET_TYPES } = await import("../__mocks__/churchappsHelpers.js");
const { isUploadableName, licensesFor, normalizeTags, resultingFileNames, validateSubmission } = await import("../helpers/SubmitValidation.js");
const { changedKeys, lintChordProBrackets, NO_MELODY_MESSAGE, notAcceptedMessage, submissionType } = await import("../helpers/SubmitValidation.js");
const { ASSET_TYPES: LOCAL_TYPES } = await import("../helpers/AssetTypes.js");

const song = ASSET_TYPES.song;
const freeshow = ASSET_TYPES["freeshow/template"];
const goodSong = { name: "Hymn", license: "WC", detail: { writer: "Anon", chordPro: "Verse 1\n[G]Sing", certified: true, videoUrl: "https://youtu.be/demo" } };
const file = (name: string, sizeBytes = 1000, action = "add") => ({ name, sizeBytes, action });

describe("registry-driven submission validation", () => {
  it("accepts a complete song with no files", () => {
    assert.deepEqual(validateSubmission(song, goodSong, [], []), []);
  });

  it("requires the type's required detail fields and licenses", () => {
    assert.match(validateSubmission(song, { ...goodSong, detail: { ...goodSong.detail, writer: "" } }, [], []).join("\n"), /Writer/);
    assert.match(validateSubmission(song, { ...goodSong, license: "CC0" }, [], []).join("\n"), /license/);
    assert.match(validateSubmission(song, { ...goodSong, name: " " }, [], []).join("\n"), /name/);
  });

  it("songs may be uploaded as WC, PD or CC-BY; the share-alike and non-commercial variants are harvest-only", () => {
    for (const license of ["WC", "PD", "CC-BY"]) assert.deepEqual(validateSubmission(song, { ...goodSong, license }, [], []), []);
    for (const license of ["CC-BY-NC", "CC-BY-SA", "CC-BY-NC-SA", "CC0", "ND"]) assert.match(validateSubmission(song, { ...goodSong, license }, [], []).join("\n"), /license must be one of: WC, PD, CC-BY/);
  });

  it("lets a granted user, and only that user, pick an extra license", () => {
    const grants = "elton:larry-holder, other:CC0";
    assert.deepEqual(licensesFor(song, "elton", grants), ["WC", "PD", "CC-BY", "larry-holder"]);
    assert.deepEqual(licensesFor(song, "someone", grants), ["WC", "PD", "CC-BY"]);
    const lh = { ...goodSong, license: "larry-holder" };
    assert.deepEqual(validateSubmission(song, lh, [], [], { licenses: licensesFor(song, "elton", grants) }), []);
    assert.match(validateSubmission(song, lh, [], [], { licenses: licensesFor(song, "someone", grants) }).join("\n"), /license must be one of/);
  });

  it("returns every blocking problem at once", () => {
    const errors = validateSubmission(song, { name: " ", license: "CC0", detail: {} }, [file("virus.exe")], []);
    assert.match(errors.join("\n"), /name/);
    assert.match(errors.join("\n"), /license/);
    assert.match(errors.join("\n"), /Writer/);
    assert.match(errors.join("\n"), /Lyrics/);
    assert.match(errors.join("\n"), /certified/);
    assert.match(errors.join("\n"), /not an accepted file/);
    assert.ok(errors.length > 1);
  });

  it("requires attestations, including the file-conditional one", () => {
    assert.match(validateSubmission(song, { ...goodSong, detail: { ...goodSong.detail, certified: false } }, [], []).join("\n"), /certified/);
    assert.match(validateSubmission(song, goodSong, [file("demoAudio.mp3")], []).join("\n"), /recordingOwned/);
    assert.deepEqual(validateSubmission(song, { ...goodSong, detail: { ...goodSong.detail, recordingOwned: true } }, [file("demoAudio.mp3")], []), []);
  });

  it("rejects unconventional names, generated names, oversized and empty files", () => {
    assert.equal(isUploadableName(song, "song.json"), false);
    assert.equal(isUploadableName(song, "demo.mp3"), false);
    assert.equal(isUploadableName(song, "../tune.abc"), false);
    assert.equal(isUploadableName(song, "tune.abc"), true);
    assert.match(validateSubmission(song, goodSong, [file("virus.exe")], []).join("\n"), /not an accepted file/);
    assert.match(validateSubmission(song, goodSong, [file("tune.abc", 2 * 1048576)], []).join("\n"), /exceeds/);
    assert.match(validateSubmission(song, goodSong, [file("tune.abc", 0)], []).join("\n"), /empty/);
  });

  it("requires the type's required roles on the resulting live set", () => {
    const payload = { name: "Wide", license: "CC0" };
    assert.match(validateSubmission(freeshow, payload, [], []).join("\n"), /content file is required/);
    assert.deepEqual(validateSubmission(freeshow, payload, [file("content.fstemplate")], []), []);
    // a modification that only touches the thumb still passes because content is already live
    assert.deepEqual(validateSubmission(freeshow, payload, [file("thumb.png")], [file("content.fstemplate")]), []);
    // removing the only content file is refused
    assert.match(validateSubmission(freeshow, payload, [file("content.fstemplate", 0, "remove")], [file("content.fstemplate")]).join("\n"), /content file is required/);
  });

  it("caps the total size of the resulting set", () => {
    const big = file("content.fstemplate", 20 * 1048576);
    assert.match(validateSubmission(freeshow, { name: "x", license: "CC0" }, [big, file("thumb.png", 40 * 1048576)], []).join("\n"), /exceeds/);
  });

  it("computes the resulting file set from live rows plus actions", () => {
    assert.deepEqual(resultingFileNames([file("a.mp3"), file("b.pdf")], [file("b.pdf", 0, "remove"), file("c.zip")]).sort(), ["a.mp3", "c.zip"]);
  });

  it("normalizes tags: trim, collapse spaces, title-case, drop empties, case-insensitive dedupe", () => {
    assert.equal(normalizeTags(" hope ,  HOLY   spirit,Hope,  "), "Hope, Holy Spirit");
    assert.equal(normalizeTags(""), "");
    assert.equal(normalizeTags(undefined), "");
  });
});

const localSong = LOCAL_TYPES.song;

describe("proposal types", () => {
  const published = { isNewAsset: false, note: "fixed the chorus chords, they were a step flat" };

  it("defaults to correction for a published asset and new otherwise, and infers translation/arrangement from the parent-song fields the site sends", () => {
    assert.equal(submissionType({}, true), "new");
    assert.equal(submissionType({}, false), "correction");
    assert.equal(submissionType({ type: "removal" }, false), "removal");
    assert.equal(submissionType({ detail: { parentSongId: "p", relationLabel: "Translation (Spanish)" } }, true), "translation");
    assert.equal(submissionType({ detail: { parentSongId: "p", translator: "Ana" } }, true), "translation");
    assert.equal(submissionType({ detail: { parentSongId: "p", relationLabel: "Arrangement" } }, true), "arrangement");
  });

  it("rejects an unknown type outright", () => {
    assert.deepEqual(validateSubmission(song, { ...goodSong, type: "remix" }, [], []), ["type must be one of: new, translation, arrangement, correction, additionalFile, recording, removal"]);
  });

  it("new song: happy path, and refused against a published asset", () => {
    assert.deepEqual(validateSubmission(song, goodSong, [], [], { type: "new", isNewAsset: true }), []);
    assert.deepEqual(validateSubmission(song, goodSong, [], [], { type: "new", isNewAsset: false }), ["a new proposal creates a new song; send a correction, additionalFile or removal for a published one"]);
  });

  it("translation: translator, parent song, published parent and a different language", () => {
    const base = { ...goodSong, type: "translation", language: "Spanish", detail: { ...goodSong.detail, translator: "Ana", parentSongId: "asset000009" } };
    const parent = { status: "published", language: "English" };
    assert.deepEqual(validateSubmission(localSong, base, [], [], { parent }), []);
    assert.deepEqual(validateSubmission(localSong, { ...base, detail: { ...base.detail, translator: " " } }, [], [], { parent }), ["Translator is required for a translation"]);
    assert.deepEqual(validateSubmission(localSong, { ...base, detail: { ...base.detail, parentSongId: "" } }, [], [], { parent }), ["The original song is required for a translation"]);
    assert.deepEqual(validateSubmission(localSong, base, [], [], { parent: null }), ["The original song is not in the library"]);
    assert.deepEqual(validateSubmission(localSong, base, [], [], { parent: { status: "unpublished", language: "English" } }), ["The original song is not in the library"]);
    assert.deepEqual(validateSubmission(localSong, { ...base, language: "English" }, [], [], { parent }), ["A translation must be in a different language from the original (English)"]);
    // no parent lookup: only the field rules apply
    assert.deepEqual(validateSubmission(localSong, { ...base, language: "English" }, [], []), []);
    assert.deepEqual(validateSubmission(localSong, { ...base, detail: { ...base.detail, translator: "x".repeat(121) } }, [], [], { parent }), ["Translator must be 120 characters or fewer"]);
  });

  it("arrangement: arranger and a published parent, any language", () => {
    const base = { ...goodSong, type: "arrangement", detail: { ...goodSong.detail, arranger: "Bo", parentSongId: "asset000009" } };
    assert.deepEqual(validateSubmission(localSong, base, [], [], { parent: { status: "published", language: "English" } }), []);
    assert.deepEqual(validateSubmission(localSong, { ...base, detail: { ...base.detail, arranger: "" } }, [], [], { parent: { status: "published" } }), ["Arranger is required for an arrangement"]);
    assert.deepEqual(validateSubmission(localSong, { ...base, detail: { ...base.detail, parentSongId: undefined } }, [], []), ["The original song is required for an arrangement"]);
    assert.deepEqual(validateSubmission(localSong, base, [], [], { parent: null }), ["The original song is not in the library"]);
    assert.deepEqual(validateSubmission(localSong, base, [], [], { parent: { status: "published", derivativesAllowed: false } }), ["The original's license does not allow translations or arrangements"]);
  });

  it("translation of an original whose license keeps derivatives with the writer is refused", () => {
    const base = { ...goodSong, type: "translation", language: "Spanish", detail: { ...goodSong.detail, translator: "Ana", parentSongId: "asset000009" } };
    assert.deepEqual(validateSubmission(localSong, base, [], [], { parent: { status: "published", language: "English", derivativesAllowed: false } }), ["The original's license does not allow translations or arrangements"]);
    assert.deepEqual(validateSubmission(localSong, base, [], [], { parent: { status: "published", language: "English", derivativesAllowed: true } }), []);
  });

  it("correction: a note of at least 10 characters, on a published asset", () => {
    assert.deepEqual(validateSubmission(song, { ...goodSong, type: "correction" }, [], [], published), []);
    assert.deepEqual(validateSubmission(song, { ...goodSong, type: "correction" }, [], [], { isNewAsset: false, note: "typo" }), ["A note of at least 10 characters is required: say what changed and why"]);
    assert.deepEqual(validateSubmission(song, { ...goodSong, type: "correction" }, [], [], { isNewAsset: false }), ["A note of at least 10 characters is required: say what changed and why"]);
    assert.deepEqual(validateSubmission(song, { ...goodSong, type: "correction" }, [], [], { isNewAsset: true, note: published.note }), ["a correction proposal changes a published song; this song is not published yet"]);
  });

  it("a contributor's proposal can't relicense the song or replace a master's license; the publisher can", () => {
    const live = { ...goodSong, license: "PD", detail: { ...goodSong.detail, masterLicense: "WC" } };
    const same = { ...live, type: "correction" };
    assert.deepEqual(validateSubmission(song, same, [], [], { ...published, livePayload: live }), []);
    assert.deepEqual(validateSubmission(song, { ...same, license: "WC" }, [], [], { ...published, livePayload: live }), ["Only the writer can change a song's license"]);
    assert.deepEqual(validateSubmission(song, { ...same, detail: { ...same.detail, masterLicense: "PD" } }, [], [], { ...published, livePayload: live }), ["Only the writer can change the master recording's license"]);
    assert.deepEqual(validateSubmission(song, { ...same, license: "WC" }, [], [], { ...published, livePayload: live, byPublisher: true }), []);
    // a first master on a song that has none names its own license
    const noMaster = { ...goodSong, license: "PD" };
    const rec = { ...noMaster, type: "recording", detail: { ...noMaster.detail, masterLicense: "CC-BY", recordingOwned: true } };
    assert.ok(!(validateSubmission(song, rec, [file("master.wav")], [], { ...published, livePayload: noMaster })).includes("Only the writer can change the master recording's license"));
  });

  it("a license with communityEdits false takes proposals from the writer only; removal requests stay open", () => {
    const closed = { ...published, communityEdits: false };
    const msg = "This song's license keeps all changes with the writer, so it does not accept proposed edits";
    assert.deepEqual(validateSubmission(song, { ...goodSong, type: "additionalFile" }, [file("tune.abc")], [], closed), [msg]);
    assert.deepEqual(validateSubmission(song, { ...goodSong, type: "correction" }, [], [], closed), [msg]);
    assert.deepEqual(validateSubmission(song, { ...goodSong, type: "correction" }, [], [], { ...closed, byPublisher: true }), []);
    assert.deepEqual(validateSubmission(song, { type: "removal" }, [], [], { ...closed, type: "removal", note: "please take this one down" }), []);
  });

  it("additionalFile: note plus at least one added file", () => {
    assert.deepEqual(validateSubmission(song, { ...goodSong, type: "additionalFile" }, [file("tune.abc")], [], published), []);
    assert.deepEqual(validateSubmission(song, { ...goodSong, type: "additionalFile" }, [], [], published), ["An additionalFile proposal must add a file"]);
    assert.deepEqual(validateSubmission(song, { ...goodSong, type: "additionalFile" }, [file("tune.abc", 0, "remove")], [file("tune.abc")], published), ["An additionalFile proposal must add a file"]);
    assert.deepEqual(validateSubmission(song, { ...goodSong, type: "additionalFile" }, [file("tune.abc")], [], { isNewAsset: false, note: "" }), ["A note of at least 10 characters is required: say what changed and why"]);
  });

  it("removal: only a note — no files, no field changes, and never for an unpublished song", () => {
    const live = { name: "Hymn", license: "WC", detail: { writer: "Anon", chordPro: "x" } };
    const ctx = { type: "removal", isNewAsset: false, note: "I no longer want this song published", livePayload: live };
    assert.deepEqual(validateSubmission(song, live, [], [], ctx), []);
    // a payload that leaves fields out is not a change
    assert.deepEqual(validateSubmission(song, { type: "removal" }, [], [], ctx), []);
    assert.deepEqual(validateSubmission(song, { ...live, name: "Renamed", detail: { ...live.detail, chordPro: "y" } }, [], [], ctx), ["A removal request cannot change fields (name, detail.chordPro)"]);
    assert.deepEqual(validateSubmission(song, live, [file("tune.abc")], [], ctx), ["A removal request cannot include files"]);
    assert.deepEqual(validateSubmission(song, live, [], [], { ...ctx, note: "please" }), ["A note of at least 10 characters is required: say why the song should come down"]);
    assert.deepEqual(validateSubmission(song, live, [], [], { ...ctx, isNewAsset: true }), ["A removal request needs a published song"]);
    // the existing fields are not re-validated, so a live song with legacy gaps can still be taken down
    assert.deepEqual(validateSubmission(song, { name: " ", license: "nope" }, [], [], { ...ctx, livePayload: { name: " ", license: "nope" } }), []);
  });

  it("changedKeys reports only keys the proposal sets to a different value", () => {
    assert.deepEqual(changedKeys({ name: "A", detail: { bpm: 80 } }, { detail: { bpm: 80 } }), []);
    assert.deepEqual(changedKeys({ name: "A", detail: { bpm: 80 } }, { name: "B", detail: { bpm: 81, songKey: "G" } }), ["name", "detail.bpm", "detail.songKey"]);
  });
});

describe("ChordPro bracket lint", () => {
  it("names the line of every unmatched bracket and blocks submit", () => {
    assert.deepEqual(lintChordProBrackets("Verse 1\n[G]Sing\n[C sing\nmore]\nok [D]"), [
      "Unmatched bracket on line 3 — every [ needs a closing ]",
      "Unmatched bracket on line 4 — every [ needs a closing ]"
    ]);
    assert.deepEqual(lintChordProBrackets("[[G]]"), ["Unmatched bracket on line 1 — every [ needs a closing ]"]);
    assert.deepEqual(lintChordProBrackets(""), []);
    assert.deepEqual(validateSubmission(song, { ...goodSong, detail: { ...goodSong.detail, chordPro: "Verse 1\n[G Sing" } }, [], []), ["Unmatched bracket on line 2 — every [ needs a closing ]"]);
  });

  it("accepts an optional 4–8 digit CCLI number and rejects anything else", () => {
    assert.deepEqual(validateSubmission(song, { ...goodSong, detail: { ...goodSong.detail, ccli: "22025" } }, [], []), []);
    assert.deepEqual(validateSubmission(song, { ...goodSong, detail: { ...goodSong.detail, ccli: "1156" } }, [], []), []);
    assert.deepEqual(validateSubmission(song, { ...goodSong, detail: { ...goodSong.detail, ccli: "" } }, [], []), []);
    assert.deepEqual(validateSubmission(song, { ...goodSong, detail: { ...goodSong.detail, ccli: "abc" } }, [], []), ["CCLI number must be 4–8 digits"]);
    assert.deepEqual(validateSubmission(song, { ...goodSong, detail: { ...goodSong.detail, ccli: "12" } }, [], []), ["CCLI number must be 4–8 digits"]);
  });
});

describe("new song file roles", () => {
  it("accepts score, scoreImage and lyrics under their conventional names and keeps sheetPdf working", () => {
    for (const name of [
      "score.musicxml", "score.xml", "score.mxl", "score.mscz", "score.ly", "scoreImage.pdf", "scoreImage.png", "scoreImage.jpg", "scoreImage.jpeg", "scoreImage.tif", "lyrics.cho", "lyrics.crd", "lyrics.txt", "sheetPdf.pdf", "tune.abc"
    ]) {
      assert.deepEqual([name, isUploadableName(localSong, name)], [name, true]);
    }
    assert.deepEqual(validateSubmission(localSong, goodSong, [file("score.musicxml", 20 * 1048576), file("scoreImage.tif", 20 * 1048576), file("lyrics.cho", 1000)], []), []);
  });

  it("rejects wrong names and extensions, and points lyrics.chordpro at lyrics.cho", () => {
    for (const name of [
      "score.pdf", "score.sib", "Score.musicxml", "scoreImage.gif", "lyrics.chordpro", "lyrics.doc", "chart.cho", "musicxml"
    ]) {
      assert.deepEqual([name, isUploadableName(localSong, name)], [name, false]);
    }
    assert.deepEqual(validateSubmission(localSong, goodSong, [file("score.sib")], []), ["score.sib is not an accepted file for Song"]);
    assert.deepEqual(validateSubmission(localSong, goodSong, [file("lyrics.chordpro")], []), ["lyrics.chordpro is generated on publish — upload ChordPro text as lyrics.cho"]);
    assert.equal(notAcceptedMessage(undefined, "x.exe"), "x.exe is not an accepted file for this type");
  });

  it("enforces the per-role size caps (25MB scores, 1MB lyrics)", () => {
    assert.deepEqual(validateSubmission(localSong, goodSong, [file("score.mscz", 26 * 1048576)], []), ["score.mscz exceeds the 25MB limit"]);
    assert.deepEqual(validateSubmission(localSong, goodSong, [file("lyrics.txt", 2 * 1048576)], []), ["lyrics.txt exceeds the 1MB limit"]);
  });

  it("keeps the base registry's other types untouched and inserts the roles before the generated files", () => {
    assert.equal(LOCAL_TYPES["freeshow/template"], ASSET_TYPES["freeshow/template"]);
    const roles = localSong.files.map((f) => f.role);
    assert.ok(roles.indexOf("lyrics") < roles.indexOf("song"));
    assertMatches(roles, arrayContaining(["demoAudio", "sheetPdf", "score", "scoreImage", "lyrics", "manifest"]));
  });
});

describe("new songs must say how the tune goes", () => {
  const bare: SubmissionPayload = { ...goodSong, detail: { ...goodSong.detail, videoUrl: undefined } };
  it("refuses chords and words alone, accepts any melody file or a video link", () => {
    assert.ok(validateSubmission(song, bare, [], []).includes(NO_MELODY_MESSAGE));
    assert.ok((validateSubmission(song, bare, [file("art.jpg")], [])).includes(NO_MELODY_MESSAGE));
    for (const name of ["demoAudio.mp3", "sheetPdf.pdf", "score.mxl", "tune.mid"]) assert.ok(!(validateSubmission(song, { ...bare, detail: { ...bare.detail, recordingOwned: true } }, [file(name)], [])).includes(NO_MELODY_MESSAGE));
    assert.deepEqual(validateSubmission(song, goodSong, [], []), []);
    assert.ok(validateSubmission(song, { ...bare, detail: { ...bare.detail, videoUrl: "youtube dot com" } }, [], []).includes("Video link must be a web address starting with https://"));
  });
  it("leaves translations and arrangements to the original's tune", () => {
    const translation = { ...bare, type: "translation", language: "Spanish", detail: { ...bare.detail, translator: "T", parentSongId: "p1" } };
    assert.ok(!validateSubmission(song, translation, [], []).includes(NO_MELODY_MESSAGE));
  });
});
