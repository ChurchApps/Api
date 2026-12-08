import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";

mock.module("@churchapps/helpers", { exports: { ...(await import("../__mocks__/churchappsHelpers.js")) } });
mock.module("../../../shared/helpers/index.js", { exports: { Permissions: { server: { admin: { contentType: "Server", action: "Admin" } } }, Environment: { commonsMusicEditors: "" } } });
mock.module("../helpers/ContentLibraryHelper.js", { exports: { ContentLibraryHelper: { songJson: mock.fn(), renderChordpro: () => "" } } });

const { ASSET_TYPES } = await import("../helpers/AssetTypes.js");
const { ReviewerHelper } = await import("../helpers/ReviewerHelper.js");
const { isUploadableName, validateSubmission } = await import("../helpers/SubmitValidation.js");
const { packageFields } = await import("../helpers/publishHooks/song.js");

const song = ASSET_TYPES.song;
const goodSong = { name: "Hymn", license: "WC", detail: { writer: "Anon", chordPro: "Verse 1\n[G]Sing", certified: true, videoUrl: "https://youtu.be/demo" } };
const withMaster = (masterLicense?: string) => ({ ...goodSong, detail: { ...goodSong.detail, recordingOwned: true, masterLicense } });
const file = (name: string, sizeBytes = 1000, action = "add") => ({ name, sizeBytes, action });
const published = { isNewAsset: false, note: "the studio master, mixed in the original key" };
const parse = (v: unknown) => (typeof v === "string" ? JSON.parse(v) : v);

describe("master recording: a second rights layer with its own license", () => {
  it("master.<audio ext> is an uploadable song file", () => {
    for (const name of ["master.wav", "master.mp3", "master.m4a", "master.flac"]) assert.equal(isUploadableName(song, name), true);
    assert.equal(isUploadableName(song, "master.zip"), false);
  });

  it("a composition alone is a complete song; a master needs a license from the uploadable set", () => {
    assert.deepEqual(validateSubmission(song, goodSong, [], []), []);
    assert.match(validateSubmission(song, withMaster(), [file("master.wav")], []).join("\n"), /masterLicense must be one of: WC, PD, CC-BY/);
    assert.match(validateSubmission(song, withMaster("CC-BY-NC"), [file("master.wav")], []).join("\n"), /masterLicense must be one of/);
    for (const lic of ["WC", "PD", "CC-BY"]) assert.deepEqual(validateSubmission(song, withMaster(lic), [file("master.wav")], []), []);
  });

  it("the composition and the master may carry different licenses", () => {
    assert.deepEqual(validateSubmission(song, { ...withMaster("PD"), license: "CC-BY" }, [file("master.wav")], []), []);
  });

  it("a master is a recording: the ownership attestation is required", () => {
    assert.match(validateSubmission(song, { ...goodSong, detail: { ...goodSong.detail, masterLicense: "WC" } }, [file("master.wav")], []).join("\n"), /recordingOwned/);
  });

  it("an accompaniment track is uploadable, needs the ownership attestation, and no master license", () => {
    assert.equal(isUploadableName(song, "accompaniment.mp3"), true);
    assert.match(validateSubmission(song, goodSong, [file("accompaniment.mp3")], []).join("\n"), /recordingOwned/);
    assert.deepEqual(validateSubmission(song, { ...goodSong, detail: { ...goodSong.detail, recordingOwned: true } }, [file("accompaniment.mp3")], []), []);
  });

  it("recording proposal: adds a master to a published song, with a note", () => {
    assert.deepEqual(validateSubmission(song, { ...withMaster("WC"), type: "recording" }, [file("master.wav")], [], published), []);
    assert.deepEqual(validateSubmission(song, { ...withMaster("WC"), type: "recording" }, [file("tune.abc")], [], published), ["A recording proposal must add a master file"]);
    assert.deepEqual(validateSubmission(song, { ...withMaster("WC"), type: "recording" }, [file("master.wav")], [], { isNewAsset: false, note: "" }), ["A note of at least 10 characters is required: say what changed and why"]);
    assert.match(validateSubmission(song, { ...withMaster("WC"), type: "recording" }, [file("master.wav")], [], { isNewAsset: true, note: published.note }).join("\n"), /not published yet/);
  });

  it("publish: the recording layer takes the master's license, the composition layers keep the asset's", () => {
    const f = packageFields({ chordPro: "Verse 1\n[G]x", songKey: "G" }, undefined, "CC-BY", "Ada", ["sources/master.wav", "masters/lyrics.chordpro"], ["sources/master.wav"], "PD");
    const rights = parse(f.rights);
    assert.deepEqual(rights.text, { license: "CC-BY", holder: "Ada" });
    assert.deepEqual(rights.recording, { license: "PD", holder: "Ada" });
  });

  it("publish: a master added later replaces the demo's recording layer; without a master the demo rides on the composition", () => {
    const existing = { chordPro: "Verse 1\n[G]x", rights: '{"text":{"license":"WC","holder":"Ada"},"recording":{"license":"WC","holder":"Ada"}}' };
    const later = packageFields({ chordPro: "Verse 1\n[G]x" }, existing, "WC", "Ada", ["sources/demoAudio.mp3", "sources/master.wav"], ["sources/master.wav"], "CC-BY");
    assert.deepEqual(parse(later.rights).recording, { license: "CC-BY", holder: "Ada" });
    const demoOnly = packageFields({ chordPro: "Verse 1\n[G]x" }, undefined, "WC", "Ada", ["sources/demoAudio.mp3"], [], undefined);
    assert.deepEqual(parse(demoOnly.rights).recording, { license: "WC", holder: "Ada" });
  });

  it("review: a master upload or a master license change is a rights change", () => {
    const live = { name: "Live", license: "WC", licenseVersion: "1.0", detail: { writer: "A", proAnswer: "No", recordingOwned: true, masterLicense: "WC" } };
    assert.equal(ReviewerHelper.rightsChange(live, live, [{ name: "tune.abc", action: "add" }]), undefined);
    assert.equal(ReviewerHelper.rightsChange(live, live, [{ name: "master.wav", action: "add" }]), "master.wav");
    assert.equal(ReviewerHelper.rightsChange(live, { ...live, detail: { ...live.detail, masterLicense: "PD" } }), "masterLicense");
  });
});
